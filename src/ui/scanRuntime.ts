/**
 * Notification runtime for the multi-asset scanners that have their own window (CRT, DRT × CDX, MSNR, Conf. entry,
 * Reversal, Liquidity, TM, Tool scan): the shared feeds picker / All markets / Auto refresh (Continuous) / Alerts
 * settings of src/ui/scanFeeds.ts, saved under the scanner's own key next to its old settings (which keep loading
 * as before), the Notifications panel's "Strategy scanners" registration (src/notify/scanners.ts), the auto refresh
 * timer with the stall watchdog, and the alerts:
 *   - each market's current setup reports a stable key (setup + stage, no time) — one alert per setup per stage,
 *     never repeated (also not when a market goes back to an earlier stage);
 *   - the first pass only records what is already there on the desktop app; the web build alerts live setups on
 *     first sight (the web server remembers sent alerts for 12 h, so restarts never repeat one);
 *   - the alert goes through app.pushEvent with its market, so src/ui/notifyMount.ts sends it to the outbox as a
 *     scanner alert (scanned: true) with that market's own chart picture (src/notify/scanChart.ts) and the web build
 *     hands it to the server's 24/7 alert engine (autoGate + 12 h dedupe).
 * Signals only: nothing here can place an order.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import type { ChartMark, ChartZone } from '../notify/scanChart';
import { sig6 } from '../indicators/scanPlanLine';
import { marketImage } from '../notify/scanChart';
import { strategyOfText } from '../notify/rules';
import { registerScanner, scannerChanged, type ScannerFilter } from '../notify/scanners';
import { IS_WEB } from '../web/flags';
import { autoScanDue, autoSelectHtml, ensureScanFeedsStyle, feedsPickerHtml, marketUniverse, maxSelectHtml, scanFeedChoices, scanFeedsOf, splitMarketKey, STALL_MS, toggleFeed, watchStoredSettings, type UniverseResult } from './scanFeeds';

export interface ScanRunSettings {
  /** Feeds to scan (none = the chart's feed). */
  feeds?: string[];
  /** Markets per feed (0 = all). */
  max: number;
  /** Auto refresh minutes; -1 = continuous; 0 = off. */
  auto: number;
  alerts: boolean;
}

/** One market's current setup after a pass. */
export interface ScanAlertItem {
  /** marketKey(kind, symbol). */
  market: string;
  /** Stable identity of the setup and its stage ('' = nothing to report). */
  key: string;
  /** Whether this stage is worth an alert (live setups; history / "waiting" are only remembered). */
  live: boolean;
  /** Alert line: "<Name> scan · SYMBOL TF · LONG <stage> · entry … · SL … · TP …". */
  text: string;
  tf: number;
  dir?: 1 | -1;
  marks?: readonly ChartMark[];
  zones?: readonly ChartZone[];
  /** The market's candles (alert picture). */
  fp?: readonly FootprintBar[];
}

/** Scan memory: the last key per market and every key already alerted. */
export interface ScanAlertMemory {
  last: Map<string, string>;
  sent: Set<string>;
}
export const newScanMemory = (): ScanAlertMemory => ({ last: new Map(), sent: new Set() });

/**
 * The items to alert after a pass (pure). A market seen for the first time is only remembered on the desktop app
 * (its setup is history); on the web build a live first sighting alerts. An item alerts when its key is new for that
 * market, live, and was never alerted before.
 */
export function scanAlertsDue<T extends Pick<ScanAlertItem, 'market' | 'key' | 'live'> & { tf?: number }>(mem: ScanAlertMemory, items: readonly T[], web = IS_WEB): T[] {
  const out: T[] = [];
  for (const it of items) {
    // Per timeframe: after a timeframe change the first pass is history again, not news.
    const mk = it.tf ? `${it.market}|${it.tf}` : it.market;
    const prev = mem.last.get(mk);
    mem.last.set(mk, it.key);
    if (!it.key || prev === it.key) continue;
    const id = `${mk}|${it.key}`;
    if (prev === undefined && !web) {
      mem.sent.add(id);
      continue;
    }
    if (!it.live || mem.sent.has(id)) continue;
    mem.sent.add(id);
    out.push(it);
  }
  if (mem.sent.size > 20_000) mem.sent = new Set([...mem.sent].slice(-10_000));
  return out;
}

/** The server-side identity of a scanner alert (no time): "<alertName>|<feed>|<symbol>|<tf>|<setup key>". */
export const scanAlertKey = (alertName: string, market: string, tf: number, key: string): string => `${alertName}|${market}|${tf}|${key}`;

/** Price text for alert lines and tables. */
export const fmtScanPx = (v: number | undefined): string => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : sig6(v));

/** Reward : risk of a plan (undefined when incomplete). */
export function planRR(dir: 1 | -1 | undefined, entry?: number, stop?: number, target?: number): number | undefined {
  if (!dir || entry === undefined || stop === undefined || target === undefined) return undefined;
  const risk = (entry - stop) * dir;
  const reward = (target - entry) * dir;
  if (!(risk > 0) || !(reward > 0)) return undefined;
  return reward / risk;
}

/** "LONG <stage> · entry 1.085 · SL 1.082 · TP 1.091 · R:R 2.0" — the plan part of an alert line. */
export function planText(dir: 1 | -1 | undefined, stage: string, entry?: number, stop?: number, target?: number): string {
  const rr = planRR(dir, entry, stop, target);
  const side = dir === 1 ? 'LONG ' : dir === -1 ? 'SHORT ' : '';
  return `${side}${stage}${entry !== undefined && Number.isFinite(entry) ? ` · entry ${fmtScanPx(entry)}` : ''}${stop !== undefined && Number.isFinite(stop) ? ` · SL ${fmtScanPx(stop)}` : ''}${target !== undefined && Number.isFinite(target) ? ` · TP ${fmtScanPx(target)}` : ''}${rr !== undefined ? ` · R:R ${rr.toFixed(1)}` : ''}`;
}

/** Price lines for the alert picture, each from its candle when known. */
export function planChartMarks(entry?: number, stop?: number, target?: number, t?: number): ChartMark[] {
  const out: ChartMark[] = [];
  if (entry !== undefined && Number.isFinite(entry)) out.push({ price: entry, label: 'Entry', color: '#e8ecf4', t });
  if (stop !== undefined && Number.isFinite(stop)) out.push({ price: stop, label: 'SL', color: '#ef5350', t });
  if (target !== undefined && Number.isFinite(target)) out.push({ price: target, label: 'TP', color: '#26a69a', t });
  return out;
}

/** A ScanAlertCore (src/indicators/scanAlerts.ts) as the runtime's alert item: "<alertName> · SYMBOL TF · LONG stage · entry … · SL … · TP … · R:R …". */
export function alertItemOf(
  alertName: string,
  market: string,
  symbol: string,
  tf: number,
  tfLabel: string,
  core: { key: string; live: boolean; stage: string; dir?: 1 | -1; entry?: number; stop?: number; target?: number; t?: number } | undefined,
  fp?: readonly FootprintBar[],
  note?: string,
): ScanAlertItem {
  if (!core) return { market, key: '', live: false, text: '', tf };
  return {
    market,
    key: core.key,
    live: core.live,
    tf,
    dir: core.dir,
    fp,
    marks: planChartMarks(core.entry, core.stop, core.target, core.t),
    text: `${alertName} · ${symbol} ${tfLabel} · ${planText(core.dir, core.stage, core.entry, core.stop, core.target)}${note ? ` · ${note}` : ''}`,
  };
}

export interface ScanRuntimeCfg {
  app: OrderflowApp;
  /** Mini-window key (opens the scanner window). */
  key: string;
  title: string;
  /** Where these settings are saved (separate from the scanner's older settings key). */
  storeKey: string;
  /** Alert prefix, e.g. "MSNR scan" — must have a rule in src/notify/rules.ts STRATEGIES. */
  alertName: string;
  /** Strategy name(s) in Notifications (default: the rule matching the alert prefix); several joined by " / ". */
  strategy?: string;
  /** The indicator button 📈 / the alert picture turns on. */
  indicator?: { btnId: string; onClass: string };
  /** Markets per feed before this runtime existed (the old "Top N" field). */
  legacyMax?: number;
  chartKind: () => string;
  /** Starts a pass (auto = refresh keeping the rows). */
  scan: (auto: boolean) => void;
  stop: () => void;
  running: () => boolean;
  progress: () => string;
  /** The scanner's own alert filter for the Notifications panel. */
  filter?: () => ScannerFilter | undefined;
  setFilter?: (v: string) => void;
  /** Called when the settings change from outside the window (Notifications panel, another tab). */
  changed: () => void;
}

export interface ScanRuntime {
  readonly S: ScanRunSettings;
  /** Feeds of the next pass. */
  kinds(): string[];
  universe(): Promise<UniverseResult>;
  feedName(kind: string): string;
  /** Toolbar: feeds picker, Top N, Auto refresh, Alerts (data-sr attributes). */
  barHtml(): string;
  /** A change event in the window; true when it was one of the runtime's fields (the window redraws). */
  handle(e: Event): boolean;
  /** A market finished (stall watchdog). */
  tick(): void;
  /** A pass started. */
  started(): void;
  /** A pass finished without being stopped: alerts the changes. */
  finished(items: readonly ScanAlertItem[]): void;
  lastScan(): number;
  /** "· next refresh in 5 min" etc. */
  autoNote(): string;
}

export function createScanRuntime(cfg: ScanRuntimeCfg): ScanRuntime {
  const { app } = cfg;
  const DEFAULTS: ScanRunSettings = { feeds: [], max: cfg.legacyMax ?? 80, auto: 0, alerts: true };
  const load = (): ScanRunSettings => {
    try {
      const s = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(cfg.storeKey) ?? '{}') as Partial<ScanRunSettings>) };
      if (!Array.isArray(s.feeds)) s.feeds = [];
      return s;
    } catch {
      return { ...DEFAULTS };
    }
  };
  const S = load();
  const save = () => {
    try {
      localStorage.setItem(cfg.storeKey, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const mem = newScanMemory();
  const startedAt = Date.now();
  let lastScan = 0;
  let progressAt = 0;
  ensureScanFeedsStyle();
  const feedName = (k: string) => scanFeedChoices().find(([v]) => v === k)?.[1] ?? k;
  const feedsChanged = () => {
    cfg.stop();
    lastScan = 0;
  };

  setInterval(() => {
    if (cfg.running() && Date.now() - progressAt > STALL_MS) {
      cfg.stop();
      lastScan = 0;
    }
    if (cfg.running() || app.replaying) return;
    if (autoScanDue(S.auto, lastScan, startedAt, Date.now())) cfg.scan(true);
  }, 5_000);

  watchStoredSettings([cfg.storeKey], () => {
    const before = (S.feeds ?? []).join('|');
    Object.assign(S, load());
    if ((S.feeds ?? []).join('|') !== before) feedsChanged();
    cfg.changed();
    scannerChanged();
  });

  registerScanner({
    key: cfg.key,
    title: cfg.title.replace(/^[^A-Za-z0-9]+/, ''),
    strategy: cfg.strategy ?? strategyOfText(`${cfg.alertName} ·`) ?? cfg.alertName,
    settings: () => ({ alerts: S.alerts, feeds: S.feeds ?? [], max: S.max, auto: S.auto }),
    update: (p) => {
      if (p.feeds && p.feeds.join('|') !== (S.feeds ?? []).join('|')) {
        S.feeds = p.feeds;
        feedsChanged();
      }
      if (p.max !== undefined) S.max = p.max;
      if (p.auto !== undefined) S.auto = p.auto;
      if (p.alerts !== undefined) S.alerts = p.alerts;
      save();
      cfg.changed();
      scannerChanged();
    },
    filter: cfg.filter,
    setFilter: cfg.setFilter,
    status: () => ({ progress: cfg.progress(), lastScan, running: cfg.running() }),
    feedChoices: () => scanFeedChoices(),
    scanNow: () => cfg.scan(false),
  });

  return {
    S,
    kinds: () => scanFeedsOf(S.feeds, cfg.chartKind()),
    universe: () => marketUniverse({ feeds: scanFeedsOf(S.feeds, cfg.chartKind()), max: S.max, source: 'market', list: '' }),
    feedName,
    barHtml: () =>
      `${feedsPickerHtml('sr', S.feeds, cfg.chartKind())} ${maxSelectHtml('sr', S.max)} <label title="Scan again on its own (also with this window closed), so alerts keep coming">Auto ${autoSelectHtml('sr', S.auto)}</label> <label title="Telegram / WhatsApp / email through Tools → Notifications: one alert per setup per stage"><input type="checkbox" data-sr="alerts"${S.alerts ? ' checked' : ''}> Alerts</label>`,
    handle: (e) => {
      if (e.type !== 'change') return false;
      const t = e.target as HTMLInputElement;
      const act = t.closest<HTMLElement>('[data-sr]')?.dataset.sr;
      if (act === 'feed') {
        S.feeds = toggleFeed(S.feeds, t.value, t.checked);
        feedsChanged();
      } else if (act === 'max') S.max = Number(t.value);
      else if (act === 'auto') S.auto = Number(t.value);
      else if (act === 'alerts') S.alerts = t.checked;
      else return false;
      save();
      scannerChanged();
      return true;
    },
    tick: () => {
      progressAt = Date.now();
    },
    started: () => {
      progressAt = Date.now();
    },
    finished: (items) => {
      lastScan = Date.now();
      const due = scanAlertsDue(mem, items);
      if (S.alerts && !app.replaying)
        for (const it of due) {
          const m = splitMarketKey(it.market);
          app.pushEvent({
            ts: Date.now(),
            level: 'signal',
            text: it.text,
            market: {
              symbol: m.symbol,
              feed: m.kind,
              tfMs: it.tf,
              key: scanAlertKey(cfg.alertName, it.market, it.tf, it.key),
              indicator: cfg.indicator,
              image: marketImage({ kind: m.kind, symbol: m.symbol, feedLabel: feedName(m.kind), tfMs: it.tf, bars: it.fp, hit: { dir: it.dir, marks: it.marks, zones: it.zones } }),
            },
          });
        }
      scannerChanged();
    },
    lastScan: () => lastScan,
    autoNote: () => (S.auto === -1 ? ' · scanning continuously' : S.auto ? ` · next refresh in ${S.auto} min` : ''),
  };
}
