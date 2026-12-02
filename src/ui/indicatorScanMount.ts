/**
 * Generic multi-asset scanner window for an indicator with a pure "scan row" function (src/indicators/*Scan.ts):
 * the asset list (market top or my watchlist), the chart timeframe to scan, per asset the most actionable stage,
 * its levels and the asset's own record; live setups first; auto refresh; alerts on stage changes; 📈 opens the asset
 * on the chart with the indicator on. Used for CRT·IRL and POI·CISD (mountCrtIrlScan / mountPoiCisdScan below).
 * Closed bars only; signals only.
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { HOUR, TIMEFRAMES, tfDivides } from '../core/timeframes';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import type { CrtBar } from '../indicators/crt';
import { crtIrlScanBars, ScanHit } from '../indicators/crtIrlScan';
import { parseWatchlist } from '../indicators/iccScan';
import { PC_SCAN_HTF_CANDLES, PC_SCAN_SHOW, PcScanShow, pcScanShows, poiCisdScanBars, scanStageAlerts } from '../indicators/poiCisdScan';
import { AF_PAIRS } from '../indicators/amdFractal';
import { amdFractalScanBars } from '../indicators/amdFractalScan';
import { afPairLabel, afPairOf, afPairProblem, loadAmdFractalUi } from './amdFractalMount';
import { loadCrtIrlUi } from './crtIrlMount';
import { loadPoiCisdUi, tfShort } from './poiCisdMount';
import { boeScanBars } from '../indicators/boeScan';
import { sniperPipFor } from '../indicators/sniperDemand';
import { loadBoeUi } from './boeMount';
import { CRTLOC_SCAN_SHOW, crtLocScanBars, crtLocScanShows } from '../indicators/crtLocScan';
import { loadCrtLocUi } from './crtLocMount';
import { registerScanner, scannerChanged } from '../notify/scanners';
import { marketImage } from '../notify/scanChart';
import { strategyOfText } from '../notify/rules';
import { autoScanDue, autoSelectHtml, fetchBarsT, seedFirstSightings, STALL_MS, watchStoredSettings, autoText, ensureScanFeedsStyle, feedsPickerHtml, marketKey, marketUniverse, maxSelectHtml, scanFeedChoices, scanFeedsOf, selectChartFeed, splitMarketKey, toggleFeed } from './scanFeeds';

const M = 60_000;
/** 'all' · 'live' (rank ≥ 4) · or a key of the scanner's own `shows` (how many rules passed, where, which side). */
type Filter = string;
interface ScanSettings {
  tf: number;
  source: 'market' | 'list';
  list: string;
  max: number;
  filter: Filter;
  auto: number;
  alerts: boolean;
  /** Feeds to scan (none = the chart's feed). */
  feeds?: string[];
}
interface Row {
  kind: string;
  info: SymbolInfo;
  hit?: ScanHit;
  err?: string;
}

export interface IndicatorScanCfg {
  app: OrderflowApp;
  /** Mini-window key and localStorage key. */
  key: string;
  storeKey: string;
  title: string;
  /** Ribbon: the indicator's button (the scan button goes next to it), the scan button id / label / tooltip. */
  anchorBtnId: string;
  btnId: string;
  btnLabel: string;
  btnTitle: string;
  /** CSS class the indicator button has while on (📈 clicks it when missing). */
  onClass: string;
  defaultTf: number;
  /** Bars fetched per asset. */
  bars: number;
  /** One-line note under the toolbar. */
  note: () => string;
  /** Alert prefix, e.g. "CRT·IRL scan". */
  alertName: string;
  /** Chart timeframes that make sense (smaller than the indicator's own timeframes). */
  tfOk: (tf: number) => boolean;
  run: (bars: CrtBar[], symbol: string, tf: number, ext?: Record<number, CrtBar[]>) => ScanHit;
  /** Higher-timeframe history fetched per asset too (closed candles), passed to run as `ext` by timeframe. */
  htf?: () => Array<{ tf: number; count: number }>;
  /** Optional extra dropdown in the toolbar (e.g. the AMD Fractal pairing); onChange may return the timeframe to scan. */
  option?: {
    label: string;
    choices: () => Array<[string, string]>;
    get: () => string;
    set: (v: string) => void;
    onChange?: () => number | undefined;
    /** Only changes which rows are shown (no rescan needed). */
    display?: boolean;
  };
  /** Rows shown (with `option` as a display filter). */
  rowFilter?: (hit: ScanHit) => boolean;
  /**
   * Extra choices of the "Show" field after "Every asset" / "Live setups only": [key, label, test] — e.g. how far down
   * the strategy's rules the asset's latest setup has got ("All rules · order placed"), where it formed, which side.
   */
  shows?: () => Array<[string, string, (hit: ScanHit) => boolean]>;
  /** Distance used to order rows of the same rank (default hit.distPct). */
  sortDist?: (hit: ScanHit) => number | undefined;
}

/** Buttons with data-open-scan="<scanner key>" (in the indicators' settings windows) open that scanner. */
let openScanHooked = false;
function hookOpenScanButtons(): void {
  if (openScanHooked) return;
  openScanHooked = true;
  document.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-open-scan]');
    if (b?.dataset.openScan) document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: b.dataset.openScan } }));
  });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtTime = (t: number | undefined) => {
  if (t === undefined) return '';
  const d = new Date(t);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
};

export function mountIndicatorScan(cfg: IndicatorScanCfg): void {
  const { app } = cfg;
  hookOpenScanButtons();
  const DEFAULTS: ScanSettings = { tf: cfg.defaultTf, source: 'market', list: '', max: 80, filter: 'all', auto: 0, alerts: true };
  const S: ScanSettings = (() => {
    try {
      return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(cfg.storeKey) ?? '{}') as Partial<ScanSettings>) };
    } catch {
      return { ...DEFAULTS };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(cfg.storeKey, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  let rows: Row[] = [];
  let scanKind = '';
  let running: AbortController | undefined;
  let progress = '';
  let lastScan = 0;
  let seen = new Map<string, string>();
  let failedFeeds: Array<{ kind: string; error: string }> = [];
  const startedAt = Date.now();
  const bodies = new Set<HTMLElement>();
  ensureScanFeedsStyle();
  const feedName = (k: string) => scanFeedChoices().find(([v]) => v === k)?.[1] ?? k;
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  // `v` (volume) rides along for scanners that need it (VWAP + VP, Key Levels: src/indicators/scanPlanLine.ts barVol).
  const toBars = (bs: readonly FootprintBar[]): CrtBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
  const reset = (why: string) => {
    rows = [];
    seen = new Map();
    progress = why;
  };
  /** Scan timeframes that suit the indicator now (its settings can change while the window is open). */
  const tfs = () => TIMEFRAMES.filter(([v]) => v >= M && cfg.tfOk(v));

  const render = () => {
    if (!bodies.size) return;
    const rank = (r: Row) => (r.hit ? r.hit.rank : r.err ? -2 : -1);
    const shown = [...rows]
      .sort((a, b) => {
        const d = (r: Row) => (r.hit ? (cfg.sortDist ? cfg.sortDist(r.hit) : r.hit.distPct) : undefined) ?? 1e9;
        return rank(b) - rank(a) || d(a) - d(b);
      })
      .filter((r) => {
        if (S.filter === 'all') return true;
        if (S.filter === 'live') return (r.hit?.rank ?? 0) >= 4;
        const t = cfg.shows?.().find(([k]) => k === S.filter)?.[2];
        return !t || (!!r.hit && t(r.hit));
      })
      .filter((r) => !cfg.rowFilter || !r.hit || cfg.rowFilter(r.hit));
    const done = rows.filter((r) => r.hit);
    const liveN = done.filter((r) => r.hit!.rank >= 4).length;
    const stageCell = (r: Row) => {
      if (r.err) return `<span class="xs-muted">${esc(r.err)}</span>`;
      const h = r.hit;
      if (!h) return '<span class="xs-muted">…</span>';
      const side = h.dir === 1 ? '<b class="xs-buy">LONG</b> ' : h.dir === -1 ? '<b class="xs-sell">SHORT</b> ' : '';
      const cls = h.rank >= 6 ? 'xs-open' : h.rank >= 4 ? 'xs-ready' : h.rank >= 2 ? 'xs-armed' : 'xs-muted';
      return `${side}<span class="${cls}">${esc(h.stage)}</span>${h.at ? `<div class="xs-muted">${esc(fmtTime(h.at))}</div>` : ''}`;
    };
    const multi = new Set(rows.map((r) => r.kind)).size > 1;
    const okTfs = tfs();
    if (okTfs.length && !okTfs.some(([v]) => v === S.tf)) S.tf = okTfs[okTfs.length - 1][0];
    const tfOpts = okTfs.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('');
    const opt = cfg.option;
    const html = `<div class="xs-win">
      <div class="xs-bar">${feedsPickerHtml('xs', S.feeds, kindNow())}
        ${opt ? `<label>${esc(opt.label)} <select data-xs="opt">${opt
          .choices()
          .map(([v, l]) => `<option value="${esc(v)}"${v === opt.get() ? ' selected' : ''}>${esc(l)}</option>`)
          .join('')}</select></label>` : ''}
        <label>TF <select data-xs="tf">${tfOpts}</select></label>
        <label>Assets <select data-xs="source"><option value="market"${S.source === 'market' ? ' selected' : ''}>Market top</option><option value="list"${S.source === 'list' ? ' selected' : ''}>My watchlist</option></select></label>
        ${S.source === 'market' ? maxSelectHtml('xs', S.max) : ''}
        <label>Show <select data-xs="filter"><option value="all"${S.filter === 'all' ? ' selected' : ''}>Every asset</option><option value="live"${S.filter === 'live' ? ' selected' : ''}>Live setups only</option>${(cfg.shows?.() ?? []).map(([k, l]) => `<option value="${esc(k)}"${S.filter === k ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
        ${running ? '<button data-xs="stop">■ Stop</button>' : '<button data-xs="scan" class="xs-go">Scan</button>'}
      </div>
      ${S.source === 'list' ? `<textarea data-xs="list" rows="2" placeholder="Symbols of the ${esc(kindNow())} feed, e.g. XAUUSD, NQ, EURUSD">${esc(S.list)}</textarea>` : ''}
      <div class="xs-bar">
        <label>Auto refresh ${autoSelectHtml('xs', S.auto)}</label>
        <label><input type="checkbox" data-xs="alerts"${S.alerts ? ' checked' : ''}> Alerts on live stage changes</label>
        ${lastScan ? `<span class="xs-muted">last scan ${esc(fmtTime(lastScan))}</span>` : ''}
      </div>
      <div class="xs-muted">${esc(progress)}${done.length && !running ? ` · ${liveN} live · ${shown.length} shown` : ''}</div>
      <div class="xs-note">${esc(cfg.note())}</div>
      <table class="xs-table"><thead><tr><th>Asset</th><th>Price</th><th>Stage (${esc(tfShort(S.tf))})</th><th>Levels</th><th>Record</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map((r) => {
                const h = r.hit;
                return `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="xs-muted">${esc(r.info.name)}</div>` : ''}${multi ? `<div class="xs-muted">${esc(feedName(r.kind))}</div>` : ''}</td><td>${h && Number.isFinite(h.price) ? esc(String(+h.price.toFixed(5))) : '—'}${h?.distPct !== undefined ? `<div class="xs-muted">${h.distPct.toFixed(2)} % from entry</div>` : ''}</td><td>${stageCell(r)}</td><td>${h?.lines.length ? h.lines.map((l, k) => (k ? `<div class="xs-muted">${esc(l)}</div>` : esc(l))).join('') : '<span class="xs-muted">—</span>'}</td><td>${h ? `${esc(h.record)}<div class="xs-muted">${esc(h.recordSub)}</div>` : ''}</td><td><button data-xs="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open the chart with the indicator on">📈</button></td></tr>`;
              })
              .join('')
          : `<tr><td colspan="6" class="xs-muted">${rows.length ? (running ? 'Scanning…' : 'No asset matches — pick another “Show” filter.') : S.source === 'list' && !parseWatchlist(S.list).length ? 'Type your symbols above, then press Scan.' : 'Press Scan.'}</td></tr>`
      }
      </tbody></table></div>`;
    for (const b of bodies) b.innerHTML = html;
  };

  /** Last time the running pass finished a market (stall watchdog). */
  let progressAt = 0;
  const scan = async (auto = false) => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    progressAt = Date.now();
    // Scan memory is per market (feed | symbol): switching feeds never re-alerts a setup already reported.
    const kinds = scanFeedsOf(S.feeds, kindNow());
    scanKind = kinds.join(', ');
    const prevRows = new Map(rows.map((r) => [marketKey(r.kind, r.info.symbol), r]));
    progress = auto ? 'Refreshing…' : 'Loading…';
    render();
    try {
      const uni = await marketUniverse({ feeds: kinds, max: S.max, source: S.source, list: S.list });
      failedFeeds = uni.failed;
      rows = uni.markets.map(({ kind, info }) => (auto ? (prevRows.get(marketKey(kind, info.symbol)) ?? { kind, info }) : { kind, info }));
      const tf = S.tf;
      const grid = new PriceGrid(1);
      let done = 0;
      let next = 0;
      const found: Array<{ symbol: string; hit: ScanHit; fp?: readonly FootprintBar[] }> = [];
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const idx = next++;
          const { kind, info } = rows[idx];
          const r: Row = { kind, info };
          try {
            const feed = createFeed(kind, info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchBarsT(feed, tf, grid, cfg.bars, ac.signal);
            const bars = toBars(fp.slice(0, -1));
            if (bars.length < 30) throw new Error('not enough history');
            let ext: Record<number, CrtBar[]> | undefined;
            for (const h of cfg.htf?.() ?? []) {
              const now = Date.now();
              const hb = await fetchBarsT(feed, h.tf, grid, h.count, ac.signal).catch(() => [] as FootprintBar[]);
              (ext ??= {})[h.tf] = toBars(hb.filter((b) => b.start + h.tf <= now));
            }
            r.hit = cfg.run(bars, info.symbol, tf, ext);
            const live = fp[fp.length - 1]?.close;
            if (live !== undefined && Number.isFinite(live)) r.hit.price = live;
            found.push({ symbol: marketKey(kind, info.symbol), hit: r.hit, fp });
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          rows[idx] = r;
          done++;
          progressAt = Date.now();
          progress = `${done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120));
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (!ac.signal.aborted) {
        // Each market's candles, for its alert's chart image.
        const fpOf = new Map(found.map((f) => [f.symbol, f.fp]));
        seedFirstSightings(seen, found);
        const changes = scanStageAlerts(seen, found);
        if (S.alerts && !app.replaying)
          for (const c of changes) {
            if (cfg.rowFilter && !cfg.rowFilter(c.hit)) continue;
            const m = splitMarketKey(c.symbol);
            app.pushEvent({
              ts: Date.now(),
              level: 'signal',
              text: `${cfg.alertName} · ${m.symbol} ${tfShort(tf)} · ${c.hit.dir === 1 ? 'LONG ' : c.hit.dir === -1 ? 'SHORT ' : ''}${c.hit.stage}${c.hit.lines.length ? ` · ${c.hit.lines.join(' · ')}` : ''}`,
              market: { symbol: m.symbol, feed: m.kind, tfMs: tf, key: `${cfg.alertName}|${c.symbol}|${tf}|${c.hit.key}`, indicator: { btnId: cfg.anchorBtnId, onClass: cfg.onClass }, image: marketImage({ kind: m.kind, symbol: m.symbol, feedLabel: feedName(m.kind), tfMs: tf, bars: fpOf.get(c.symbol), hit: c.hit }) },
            });
          }
        lastScan = Date.now();
      }
      const failed = rows.filter((r) => r.err).length;
      const feedsTxt = kinds.length > 1 ? ` on ${kinds.length} feeds` : '';
      const badFeeds = failedFeeds.length ? ` · no symbol list: ${failedFeeds.map((f) => feedName(f.kind)).join(', ')}` : '';
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets${feedsTxt} · ${tfShort(tf)}${failed ? ` · ${failed} without data` : ''}${badFeeds}${S.auto ? ` · ${autoText(S.auto)}` : ''}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
    scannerChanged();
  };

  // Auto refresh also starts on its own (no manual Scan first) and runs with the window closed, so alerts keep coming.
  setInterval(() => {
    // A pass that stopped making progress (a feed that never answers) is stopped and started again.
    if (running && Date.now() - progressAt > STALL_MS) {
      running.abort();
      running = undefined;
      progress = 'Restarting: the last pass stopped making progress.';
      lastScan = 0;
    }
    if (running || app.replaying) return;
    if (autoScanDue(S.auto, lastScan, startedAt, Date.now())) void scan(true);
  }, 5_000);

  const view = (kind: string, symbol: string) => {
    selectChartFeed(kind);
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    if (tfSel) {
      if (!Array.from(tfSel.options).some((o) => Number(o.value) === S.tf)) {
        const o = document.createElement('option');
        o.value = String(S.tf);
        o.textContent = tfShort(S.tf);
        tfSel.appendChild(o);
      }
      tfSel.value = String(S.tf);
    }
    const b = document.getElementById(cfg.anchorBtnId);
    if (b && !b.classList.contains(cfg.onClass)) b.click();
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-xs]')?.dataset.xs;
    if (act === 'list') {
      if (e.type === 'input' || e.type === 'change') {
        S.list = (t as HTMLTextAreaElement).value;
        save();
      }
      return;
    }
    if (e.type === 'input') return;
    if (e.type === 'change') {
      const val = (t as HTMLSelectElement).value;
      if (act === 'tf') {
        S.tf = Number(val);
        reset('Timeframe changed — press Scan.');
      } else if (act === 'opt' && cfg.option) {
        cfg.option.set(val);
        if (!cfg.option.display) {
          const tf = cfg.option.onChange?.();
          if (tf !== undefined && cfg.tfOk(tf)) S.tf = tf;
          reset(`${cfg.option.label} changed — press Scan.`);
        }
      } else if (act === 'source') {
        S.source = val === 'list' ? 'list' : 'market';
        reset('');
      } else if (act === 'feed') {
        const c = t as HTMLInputElement;
        S.feeds = toggleFeed(S.feeds, c.value, c.checked);
        rows = [];
        progress = 'Feeds changed — press Scan (or wait for Auto refresh).';
        lastScan = 0;
      } else if (act === 'max') S.max = Number(val);
      else if (act === 'filter') S.filter = val === 'live' || (cfg.shows?.() ?? []).some(([k]) => k === val) ? val : 'all';
      else if (act === 'auto') S.auto = Number(val);
      else if (act === 'alerts') S.alerts = (t as HTMLInputElement).checked;
      else return;
      save();
      render();
      return;
    }
    if (act === 'scan') void scan();
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') {
      const b = t.closest<HTMLElement>('[data-sym]')!;
      view(b.dataset.kind || kindNow(), b.dataset.sym!);
    }
  };

  if (!document.getElementById('xs-style')) {
    const st = document.createElement('style');
    st.id = 'xs-style';
    st.textContent = `.xs-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.xs-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.xs-bar label{display:flex;gap:4px;align-items:center}
.xs-win textarea{width:100%;box-sizing:border-box;font:inherit;resize:vertical}
.xs-go{background:#2962ff;color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.xs-note{color:var(--muted,#8a93a6);font-size:11px;line-height:1.35}
.xs-table{width:100%;border-collapse:collapse}.xs-table th{text-align:left;color:var(--muted,#8a93a6);font-weight:500;border-bottom:1px solid rgba(255,255,255,.1);padding:3px 6px}
.xs-table td{border-bottom:1px solid rgba(255,255,255,.06);padding:4px 6px;vertical-align:top}.xs-table td:last-child{width:1%}.xs-table button{cursor:pointer;padding:2px 6px}
.xs-buy{color:#26a69a}.xs-sell{color:#ef5350}.xs-open{color:#26a69a;font-weight:600}.xs-ready{color:#f2b705;font-weight:600}.xs-armed{color:#ce93d8;font-weight:600}.xs-muted{color:var(--muted,#8a93a6);font-size:11px}`;
    document.head.append(st);
  }
  // Tools → Notifications → Monitor → Strategy scanners: the same settings as this window.
  // Settings changed in another tab / device / the alert engine's copy: follow them live.
  watchStoredSettings([cfg.storeKey], () => {
    const before = (S.feeds ?? []).join('|');
    let saved: Partial<ScanSettings> = {};
    try {
      saved = JSON.parse(localStorage.getItem(cfg.storeKey) ?? '{}') as Partial<ScanSettings>;
    } catch {
      /* keep the defaults */
    }
    Object.assign(S, DEFAULTS, saved);
    if ((S.feeds ?? []).join('|') !== before) {
      running?.abort();
      running = undefined;
      rows = [];
      lastScan = 0;
    }
    render();
    scannerChanged();
  });
  registerScanner({
    key: cfg.key,
    title: cfg.title.replace(/^[^A-Za-z0-9]+/, ''),
    strategy: strategyOfText(`${cfg.alertName} ·`) ?? cfg.alertName,
    settings: () => ({ alerts: S.alerts, feeds: S.feeds ?? [], max: S.max, auto: S.auto }),
    update: (p) => {
      if (p.feeds && p.feeds.join('|') !== (S.feeds ?? []).join('|')) {
        S.feeds = p.feeds;
        running?.abort();
        running = undefined;
        rows = [];
        lastScan = 0;
        progress = 'Feeds changed — the next scan starts shortly.';
      }
      if (p.max !== undefined) S.max = p.max;
      if (p.auto !== undefined) S.auto = p.auto;
      if (p.alerts !== undefined) S.alerts = p.alerts;
      save();
      render();
      scannerChanged();
    },
    status: () => ({ progress, lastScan, running: !!running }),
    feedChoices: () => scanFeedChoices(),
    scanNow: () => void scan(),
    filter: () => (cfg.option?.display ? { label: cfg.option.label, choices: cfg.option.choices(), value: cfg.option.get() } : undefined),
    setFilter: (v) => {
      if (!cfg.option?.display) return;
      cfg.option.set(v);
      render();
      scannerChanged();
    },
  });
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: cfg.key,
        title: cfg.title,
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          body.addEventListener('input', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
            body.removeEventListener('input', onWin);
          };
        },
      },
    }),
  );
  let shownKind = kindNow();
  setInterval(() => {
    const k = kindNow();
    // Follows the chart's feed only when no feed is ticked.
    if (!running && k !== shownKind && !S.feeds?.length) {
      shownKind = k;
      if (k !== scanKind) {
        scanKind = '';
        reset('');
        lastScan = 0;
      }
      render();
    }
  }, 1000);

  const main = document.getElementById(cfg.anchorBtnId);
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.id = cfg.btnId;
  btn.title = cfg.btnTitle;
  btn.innerHTML = `<span>🔎</span>${esc(cfg.btnLabel)}`;
  btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: cfg.key } })));
  if (main) main.after(btn);
}

/** "Show" choices from a scanner's stage ranks: [key, label, minimum rank] (rules passed), then long / short live. */
type ShowFn = (hit: ScanHit) => boolean;
function rankShows(steps: Array<[string, string, number]>): () => Array<[string, string, ShowFn]> {
  return () => [
    ...steps.map(([k, l, r]): [string, string, ShowFn] => [k, l, (h) => h.rank >= r]),
    ['long', 'Long setups (live)', (h) => h.dir === 1 && h.rank >= 4],
    ['short', 'Short setups (live)', (h) => h.dir === -1 && h.rank >= 4],
  ];
}

export function mountCrtIrlScan(ctx: { app: OrderflowApp }): void {
  mountIndicatorScan({
    app: ctx.app,
    shows: rankShows([
      ['ctx', 'CRT with context swept · waiting for the LTF shift or later', 5],
      ['order', 'All rules · limit placed or in trade', 6],
      ['trade', 'In trade', 7],
    ]),
    key: 'crt-irl-scan',
    storeKey: 'trademax.crtIrlScan.v1',
    title: '🔎 CRT · IRL/ERL scan',
    anchorBtnId: 'crtIrlBtn',
    btnId: 'crtIrlScanBtn',
    btnLabel: 'CRT·IRL scan',
    btnTitle: 'CRT + IRL / ERL on many assets: CRTs with liquidity context waiting for the lower-timeframe shift, limits waiting, trades open, levels and each asset’s record; auto refresh and alerts',
    onClass: 'ci-on',
    defaultTf: 15 * M,
    bars: 2000,
    alertName: 'CRT·IRL scan',
    tfOk: (tf) => tf < loadCrtIrlUi().htf,
    note: () => `Your CRT·IRL settings apply (context timeframe ${tfShort(loadCrtIrlUi().htf)}; right-click the CRT·IRL button). Only CRTs with context (at IRL, or after an ERL sweep) are listed as setups. Closed bars only; nothing is traded.`,
    run: (bars) => {
      const ui = loadCrtIrlUi();
      return crtIrlScanBars(bars, ui.htf, ui.p);
    },
  });
}

export function mountAmdFractalScan(ctx: { app: OrderflowApp }): void {
  mountIndicatorScan({
    app: ctx.app,
    shows: rankShows([
      ['manip', 'Manipulation leg · waiting for the close back or later', 5],
      ['order', 'All rules · limit at the open or in trade', 6],
      ['trade', 'In trade', 7],
    ]),
    key: 'amd-fractal-scan',
    storeKey: 'trademax.amdFractalScan.v1',
    title: '🔎 AMD Fractal scan',
    anchorBtnId: 'amdFractalBtn',
    btnId: 'amdFractalScanBtn',
    btnLabel: 'AMD Fractal scan',
    btnTitle: 'AMD Fractal (Power of 3) on many assets: where each asset’s current higher-timeframe candle is in its accumulation → manipulation → distribution, manipulations waiting for the close back through the open, PO3 trades with entry / stop / target, and each asset’s record; auto refresh and alerts',
    onClass: 'af-on',
    defaultTf: 15 * M,
    bars: 2000,
    alertName: 'AMD Fractal scan',
    tfOk: (tf) => {
      const [ltf] = afScanPair();
      return tf <= ltf && tfDivides(tf, ltf);
    },
    option: {
      label: 'Pairing',
      choices: () => [['ind', `Same as the indicator (${afPairLabel(loadAmdFractalUi())})`], ...AF_PAIRS.map(([, , l], i): [string, string] => [String(i), l])],
      get: afScanPairKey,
      set: (v) => {
        try {
          localStorage.setItem(AF_SCAN_PAIR_KEY, v);
        } catch {
          /* storage unavailable */
        }
      },
      onChange: () => afScanPair()[0],
    },
    note: () => {
      const [ltf, htf] = afScanPair();
      const bad = afPairProblem(ltf, htf);
      if (bad) return `⚠ The indicator's custom pairing cannot run: ${bad}. Pick a pairing above, or right-click the AMD Fractal button to change it.`;
      return `Scanning ${afScanPairLabel()} with your other AMD Fractal settings (right-click the AMD Fractal button). Live = a manipulation waiting for the close back through the open, a limit waiting, or a trade open. 📈 opens the chart with the indicator's own pairing. Closed bars only; nothing is traded.`;
    },
    run: (bars) => {
      const [ltf, htf] = afScanPair();
      const bad = afPairProblem(ltf, htf);
      if (bad) throw new Error(`pairing: ${bad}`);
      return amdFractalScanBars(bars, ltf, htf, loadAmdFractalUi().p);
    },
  });
}

/** The AMD Fractal scan's own pairing choice: 'ind' (follow the indicator, incl. custom) or a preset index. */
const AF_SCAN_PAIR_KEY = 'trademax.amdFractalScan.pair';
const afScanPairKey = (): string => {
  try {
    const v = localStorage.getItem(AF_SCAN_PAIR_KEY) ?? 'ind';
    return v === 'ind' || AF_PAIRS[Number(v)] ? v : 'ind';
  } catch {
    return 'ind';
  }
};
const afScanPair = (): [number, number] => {
  const v = afScanPairKey();
  return v === 'ind' ? afPairOf(loadAmdFractalUi()) : [AF_PAIRS[Number(v)][0], AF_PAIRS[Number(v)][1]];
};
const afScanPairLabel = (): string => {
  const v = afScanPairKey();
  return v === 'ind' ? afPairLabel(loadAmdFractalUi()) : AF_PAIRS[Number(v)][2];
};

/** POI·CISD scan display filter (PC_SCAN_SHOW). */
const PC_SCAN_SHOW_KEY = 'trademax.poiCisdScan.show';
const pcScanShow = (): PcScanShow => {
  try {
    const v = localStorage.getItem(PC_SCAN_SHOW_KEY);
    return PC_SCAN_SHOW.some(([k]) => k === v) ? (v as PcScanShow) : 'any';
  } catch {
    return 'any';
  }
};

export function mountPoiCisdScan(ctx: { app: OrderflowApp }): void {
  mountIndicatorScan({
    app: ctx.app,
    key: 'poi-cisd-scan',
    storeKey: 'trademax.poiCisdScan.v1',
    title: '🔎 POI · CISD scan',
    anchorBtnId: 'poiCisdBtn',
    btnId: 'poiCisdScanBtn',
    btnLabel: 'POI·CISD scan',
    btnTitle: 'Top-down POI → CISD on many assets: where each asset’s current leg stands (waiting for the POI, mitigated, swept, CISD with the limit waiting, in trade), its draw on liquidity, POIs and record; auto refresh and alerts',
    onClass: 'pc-on',
    defaultTf: 15 * M,
    bars: 2500,
    alertName: 'POI·CISD scan',
    tfOk: (tf) => tf < loadPoiCisdUi().mtf && tf <= HOUR,
    option: {
      label: 'Show',
      display: true,
      choices: () => PC_SCAN_SHOW.map(([v, l]): [string, string] => [v, v === 'extreme' ? `Extreme OB ${tfShort(loadPoiCisdUi().htf)} still valid` : l]),
      get: () => pcScanShow(),
      set: (v) => {
        try {
          localStorage.setItem(PC_SCAN_SHOW_KEY, v);
        } catch {
          /* storage unavailable */
        }
      },
    },
    rowFilter: (h) => pcScanShows(h, pcScanShow()),
    sortDist: (h) => (pcScanShow() === 'extreme' ? h.extreme?.distPct : h.distPct),
    note: () => {
      const ui = loadPoiCisdUi();
      const htf = tfShort(ui.htf);
      return `Your POI·CISD settings apply (${htf} structure → ${tfShort(ui.mtf)} mitigation; right-click the POI·CISD button). Sorted by how far the current leg has progressed. Show: “Point of total liquidity formed” = the mitigation high / low was swept and the extreme since that sweep is set (waiting for the CISD, limit waiting or in trade; the stop sits beyond it). “Extreme OB ${htf} still valid” = the current leg's Extreme OB has never been closed through and the leg is still running (nearest first). “DOL taken” = after the POI mitigation price reached the draw on liquidity — the leg is complete, wait for the next ${htf} break of structure. Closed bars only; nothing is traded.`;
    },
    // Older history for the structure: the mitigation timeframe (up to 1000 candles) and the structure timeframe, so
    // about PC_SCAN_HTF_CANDLES structure candles exist in front of the scanned bars.
    htf: () => {
      const ui = loadPoiCisdUi();
      return [
        { tf: ui.mtf, count: Math.min(1000, Math.max(200, Math.ceil((PC_SCAN_HTF_CANDLES * ui.htf) / ui.mtf))) },
        { tf: ui.htf, count: PC_SCAN_HTF_CANDLES + 10 },
      ];
    },
    run: (bars, _symbol, _tf, ext) => {
      const ui = loadPoiCisdUi();
      return poiCisdScanBars(bars, ui.htf, ui.mtf, ui.p, { mtf: ext?.[ui.mtf], htf: ext?.[ui.htf] });
    },
  });
}

export function mountBoeScan(ctx: { app: OrderflowApp }): void {
  mountIndicatorScan({
    app: ctx.app,
    shows: rankShows([
      ['bias', 'Bias set (B: 4H candle sweep in the IRL)', 2],
      ['shift', 'Order-flow shift (B + O)', 3],
      ['irl', '15m IRL to trade from (B + O)', 4],
      ['tap', 'Price in the 15m IRL · waiting for the 1m entry', 5],
      ['order', 'All rules · order placed or in trade', 6],
      ['trade', 'In trade', 7],
    ]),
    key: 'boe-scan',
    storeKey: 'trademax.boeScan.v1',
    title: '🔎 BOE scan — Bias · Orderflow · Entry',
    anchorBtnId: 'boeBtn',
    btnId: 'boeScanBtn',
    btnLabel: 'BOE scan',
    btnTitle: 'BOE scalping model on many assets: each asset’s 4H bias (candle sweep in a 4H IRL), 15m order flow (sweep + shift → 15m IRL), whether price is back in the 15m IRL, the 1m entry and its record; auto refresh and alerts',
    onClass: 'boe-on',
    defaultTf: M,
    bars: 3000,
    alertName: 'BOE scan',
    tfOk: (tf) => tf < loadBoeUi().ofTf && tf <= 5 * M,
    htf: () => {
      const ui = loadBoeUi();
      return [
        { tf: ui.biasTf, count: 200 },
        { tf: ui.ofTf, count: 600 },
      ];
    },
    note: () => {
      const ui = loadBoeUi();
      return `Your BOE settings apply (${tfShort(ui.biasTf)} bias → ${tfShort(ui.ofTf)} order flow → this timeframe; right-click the BOE button). Each asset's real ${tfShort(ui.biasTf)} and ${tfShort(ui.ofTf)} history is loaded with its ${tfShort(M)} bars. Sorted by how far the current bias has progressed: in trade, limit waiting, price in the ${tfShort(ui.ofTf)} IRL (waiting for the 1m BPR / sweep → MSS → FVG), waiting for the retrace, bias set. “Neutral” = the ERL was taken. Closed bars only; nothing is traded.`;
    },
    run: (bars, symbol, _tf, ext) => {
      const ui = loadBoeUi();
      const pip = ui.p.pip > 0 ? ui.p.pip : sniperPipFor(symbol, bars[bars.length - 1]?.c ?? 1);
      return boeScanBars(bars, { ...ui.p, pip }, { biasTf: ui.biasTf, ofTf: ui.ofTf, extBias: ext?.[ui.biasTf], extOf: ext?.[ui.ofTf], tfName: tfShort });
    },
  });
}

export function mountCrtLocScan(ctx: { app: OrderflowApp }): void {
  mountIndicatorScan({
    shows: () => [
      ...CRTLOC_SCAN_SHOW.filter(([k]) => k !== 'any').map(([k, l]): [string, string, ShowFn] => [k, l, (h) => crtLocScanShows(h, k)]),
      ['long', 'Long setups (live)', (h) => h.dir === 1 && h.rank >= 4],
      ['short', 'Short setups (live)', (h) => h.dir === -1 && h.rank >= 4],
    ],
    app: ctx.app,
    key: 'crt-loc-scan',
    storeKey: 'trademax.crtLocScan.v1',
    title: '🔎 CRT·Loc scan — range · sweep · FVG (CRT lessons)',
    anchorBtnId: 'crtLocBtn',
    btnId: 'crtLocScanBtn',
    btnLabel: 'CRT·Loc scan',
    btnTitle: 'CRT Model + Location on many assets: each asset’s latest CRT-TF sweep that closed back inside, where it formed (supply / demand, end of a pullback, major level), the trend, the FVG entry and its record; auto refresh and alerts',
    onClass: 'crtl-on',
    defaultTf: 5 * M,
    bars: 3000,
    alertName: 'CRT·Loc scan',
    tfOk: (tf) => tf < loadCrtLocUi().tf,
    htf: () => {
      const ui = loadCrtLocUi();
      const out = [{ tf: ui.tf, count: 400 }];
      if (ui.ctxTf !== ui.tf) out.push({ tf: ui.ctxTf, count: 300 });
      if (ui.tf !== 24 * HOUR && ui.ctxTf !== 24 * HOUR) out.push({ tf: 24 * HOUR, count: 60 });
      return out;
    },
    note: () => {
      const ui = loadCrtLocUi();
      return `Your CRT·Loc settings apply (${tfShort(ui.tf)} CRT candle → this timeframe; zones and levels on ${tfShort(ui.ctxTf)}; right-click the CRT·Loc button). Each asset's real ${tfShort(ui.tf)}, ${tfShort(ui.ctxTf)} and daily history is loaded with its bars. Sorted by how far the latest setup has progressed: in trade, limit waiting, FVG formed, swept and waiting for the FVG; “filtered” = a valid sweep the location / trend / mistake rules rejected. The news filter is not applied in the scan. Closed bars only; nothing is traded.`;
    },
    run: (bars, symbol, _tf, ext) => {
      const ui = loadCrtLocUi();
      const pip = ui.p.pip > 0 ? ui.p.pip : sniperPipFor(symbol, bars[bars.length - 1]?.c ?? 1);
      return crtLocScanBars(bars, { ...ui.p, pip }, { tf: ui.tf, ctxTf: ui.ctxTf, ext: ext?.[ui.tf], extCtx: ext?.[ui.ctxTf], extDaily: ext?.[24 * HOUR], tfName: tfShort });
    },
  });
}
