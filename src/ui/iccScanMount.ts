/**
 * ICC scan — Indicators & Strategies → ICC → 🔎 ICC scan: the ICC engine (src/indicators/icc.ts, glue in
 * src/indicators/iccScan.ts) on many assets at once, with the user's saved ICC settings (trademax.icc.v1: phase /
 * agreement timeframes, alignment, level, entry, stop, sessions, news blackouts). Assets: the top N of the chart's
 * market, or your own watchlist. Per asset it lists the most actionable live setup — in trade, correction with the
 * small-TF shift (ready), correction, indication — with direction, stage, when that stage began, entry / stop /
 * halfway / target (planned until the continuation fills) and the asset's own ICC record. Auto refresh rescans every
 * 1 / 5 / 15 minutes; alerts fire on stage changes between scans. 📈 opens the asset on the chart with ICC on.
 * Signals only; nothing is traded.
 *
 * Usage (main.ts, after mountIcc): mountIccScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { blackoutWindows, fetchCalendar, filterEvents } from '../analysis/calendar';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { registerScanner, scannerChanged } from '../notify/scanners';
import { marketImage } from '../notify/scanChart';
import { autoScanDue, autoSelectHtml, fetchBarsT, seedFirstSightings, STALL_MS, watchStoredSettings, autoText, ensureScanFeedsStyle, feedsPickerHtml, marketKey, marketUniverse, maxSelectHtml, scanFeedChoices, scanFeedsOf, selectChartFeed, splitMarketKey, toggleFeed } from './scanFeeds';
import type { AlcBar } from '../indicators/alchemist';
import { ICC_DEFAULTS, IccParams } from '../indicators/icc';
import { IccAlertLevel, iccAlertText, IccScanHit, iccScanBars, iccStageAlerts, ICC_STAGE_RANK, ICC_STAGE_TEXT, parseWatchlist, ICC_SCAN_SHOW, iccScanShows, iccScanShowOf, IccScanShow } from '../indicators/iccScan';
import { TIMEFRAMES } from '../core/timeframes';

const KEY = 'trademax.iccScan.v1';
const M = 60_000;
const H = 3_600_000;
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
/** The "Show" display filter (pure, in ../indicators/iccScan.ts): rules passed so far, side. */
type Filter = IccScanShow;
const FILTERS = ICC_SCAN_SHOW;

interface ScanSettings {
  tf: number;
  source: 'market' | 'list';
  list: string;
  max: number;
  filter: Filter;
  /** Minutes between automatic rescans (0 = off). */
  auto: number;
  alerts: boolean;
  alertLevel: IccAlertLevel;
  /** Feeds to scan (none = the chart\'s feed). */
  feeds?: string[];
}
const DEFAULTS: ScanSettings = { tf: 15 * M, source: 'market', list: '', max: 80, filter: 'live', auto: 0, alerts: true, alertLevel: 'ready' };

interface Row {
  kind: string;
  info: SymbolInfo;
  hit?: IccScanHit;
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? (ms % H === 0 ? `${ms / H}H` : `${ms / M}m`);
const trendTxt = (t: number) => (t > 0 ? '<span class="ics-buy">▲</span>' : t < 0 ? '<span class="ics-sell">▼</span>' : '–');
const fmtTime = (t: number | undefined) => {
  if (t === undefined) return '';
  const d = new Date(t);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
};

/** The ICC settings saved by the ICC window (trademax.icc.v1), defaults where missing. */
function iccSettings(): { p: Omit<IccParams, 'blackouts'>; news: boolean; newsMin: number } {
  const { blackouts: _b, ...base } = ICC_DEFAULTS;
  try {
    const raw = JSON.parse(localStorage.getItem('trademax.icc.v1') ?? '{}') as { p?: Partial<IccParams>; news?: boolean; newsMin?: number };
    return { p: { ...base, ...(raw.p ?? {}) }, news: raw.news ?? true, newsMin: raw.newsMin ?? 10 };
  } catch {
    return { p: base, news: true, newsMin: 10 };
  }
}

export function mountIccScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const S: ScanSettings = (() => {
    try {
      return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings>) };
    } catch {
      return { ...DEFAULTS };
    }
  })();
  S.filter = iccScanShowOf(S.filter); // a stored choice this version does not know → Every asset
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  let rows: Row[] = [];
  let scanKind = '';
  let running: AbortController | undefined;
  let progress = '';
  let lastScan = 0;
  /** symbol → stage key, for the stage-change alerts; reset when the market, timeframe or list changes. */
  let seen = new Map<string, string>();
  let failedFeeds: Array<{ kind: string; error: string }> = [];
  const startedAt = Date.now();
  ensureScanFeedsStyle();
  const feedName = (k: string) => scanFeedChoices().find(([v]) => v === k)?.[1] ?? k;
  const multiFeeds = () => new Set(rows.map((r) => r.kind)).size > 1;
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  const toBars = (bs: readonly FootprintBar[]): AlcBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
  const reset = (why: string) => {
    running?.abort();
    running = undefined;
    rows = [];
    seen = new Map();
    progress = why;
  };

  // News blackouts (high-impact USD) — the ICC window's own setting.
  let blackouts: Array<{ from: number; to: number }> = [];
  let newsAt = 0;
  const loadNews = async () => {
    const cs = iccSettings();
    if (!cs.news) return (blackouts = []);
    if (Date.now() - newsAt < 3_600_000 && blackouts.length) return blackouts;
    try {
      blackouts = blackoutWindows(filterEvents(await fetchCalendar(false), 'High', 'USD'), cs.newsMin, cs.newsMin).map((w) => ({ from: w.from, to: w.to }));
      newsAt = Date.now();
    } catch {
      blackouts = [];
    }
    return blackouts;
  };

  const pass = (r: Row): boolean => iccScanShows(r.hit, S.filter);

  const stageCell = (r: Row): string => {
    if (r.err) return `<span class="ics-muted">${esc(r.err)}</span>`;
    const h = r.hit;
    if (!h) return '<span class="ics-muted">…</span>';
    const s = h.setup;
    if (!s || h.stage === 'none') return `<span class="ics-muted">${ICC_STAGE_TEXT.none}</span>`;
    const side = s.dir === 1 ? '<b class="ics-buy">LONG</b>' : '<b class="ics-sell">SHORT</b>';
    const stage = h.stage === 'done' ? `${ICC_STAGE_TEXT.done} (${esc(s.phase)}${s.r !== undefined ? ` ${s.r >= 0 ? '+' : ''}${s.r.toFixed(2)}R` : ''})` : ICC_STAGE_TEXT[h.stage];
    const cls = h.stage === 'open' ? 'ics-open' : h.stage === 'ready' ? 'ics-ready' : '';
    const age = h.barsAgo !== undefined ? (h.barsAgo === 0 ? 'last bar' : `${h.barsAgo} bar${h.barsAgo === 1 ? '' : 's'} ago`) : '';
    return `${side} <span class="${cls}">${esc(stage)}</span><div class="ics-muted">${esc(fmtTime(h.at))}${age ? ` · ${age}` : ''} · LOI ${fmtP(s.loi)} · hold ${fmtP(s.guard)}</div>`;
  };
  const levelsCell = (r: Row): string => {
    const p = r.hit?.plan;
    if (!p || r.hit?.stage === 'done') return '<span class="ics-muted">—</span>';
    return `${p.planned ? '<span class="ics-muted">plan</span> ' : ''}Entry ${fmtP(p.entry)} · Stop ${fmtP(p.stop)}<div>½ ${fmtP(p.half)} · Target ${fmtP(p.target)}</div>`;
  };
  const recordCell = (r: Row): string => {
    const st = r.hit?.stats;
    if (!st || !st.trades) return '<span class="ics-muted">—</span>';
    return `${st.winRate.toFixed(0)} % · ${st.totalR >= 0 ? '+' : ''}${st.totalR.toFixed(1)}R<div class="ics-muted">${st.trades} trades</div>`;
  };

  const render = () => {
    if (!bodies.size) return;
    const done = rows.filter((r) => r.hit);
    const rank = (r: Row) => (r.hit ? ICC_STAGE_RANK[r.hit.stage] : r.err ? 20 : 10);
    const sorted = [...rows].sort((a, b) => rank(a) - rank(b) || (a.hit?.barsAgo ?? 1e9) - (b.hit?.barsAgo ?? 1e9) || (a.hit?.distLoiAtr ?? 99) - (b.hit?.distLoiAtr ?? 99));
    const shown = sorted.filter(pass);
    const n = (st: IccScanHit['stage']) => done.filter((r) => r.hit!.stage === st).length;
    const cs = iccSettings();
    const html = `<div class="ics-win">
      <div class="ics-bar">
        ${feedsPickerHtml('ics', S.feeds, kindNow())}
        <label>Chart TF <select data-ics="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Assets <select data-ics="source"><option value="market"${S.source === 'market' ? ' selected' : ''}>Market top</option><option value="list"${S.source === 'list' ? ' selected' : ''}>My watchlist</option></select></label>
        ${S.source === 'market' ? maxSelectHtml('ics', S.max) : ''}
        <label>Show <select data-ics="filter">${FILTERS.map(([v, l]) => `<option value="${v}"${v === S.filter ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        ${running ? '<button data-ics="stop">■ Stop</button>' : '<button data-ics="scan" class="ics-go">Scan</button>'}
      </div>
      ${S.source === 'list' ? `<textarea data-ics="list" rows="2" placeholder="Symbols of the ${esc(kindNow())} feed, e.g. BTCUSDT, ETHUSDT (commas, spaces or new lines)">${esc(S.list)}</textarea>` : ''}
      <div class="ics-bar">
        <label>Auto refresh ${autoSelectHtml('ics', S.auto)}</label>
        <label class="ics-chk"><input type="checkbox" data-ics="alerts"${S.alerts ? ' checked' : ''}> Alerts on</label>
        <select data-ics="alertLevel" title="Which stage changes alert"><option value="any"${S.alertLevel === 'any' ? ' selected' : ''}>every stage</option><option value="ready"${S.alertLevel === 'ready' ? ' selected' : ''}>ready + entries</option><option value="open"${S.alertLevel === 'open' ? ' selected' : ''}>entries only</option></select>
        ${lastScan ? `<span class="ics-muted">last scan ${esc(fmtTime(lastScan))}</span>` : ''}
      </div>
      <div class="ics-sum">${esc(progress)}${done.length && !running ? ` · ${n('open')} in trade · ${n('ready')} ready · ${n('correction')} correction · ${n('indication')} indication · ${shown.length} shown` : ''}</div>
      ${S.tf >= cs.p.structMs ? `<div class="ics-warn">The chart timeframe should be below the ICC phase timeframe (${esc(tfLabel(cs.p.structMs))}): pick 5m or 15m, or change it in the ICC window.</div>` : ''}
      <div class="ics-note">Your ICC settings: phases on ${esc(tfLabel(cs.p.structMs))}, must agree with ${esc(tfLabel(cs.p.htfMs))} (${esc(cs.p.align)}), ${cs.p.ltfConfirm ? 'small-TF shift required' : 'no shift needed'}, sessions ${[cs.p.london && 'London', cs.p.newYork && 'New York', cs.p.asia && 'Asia'].filter(Boolean).join(' / ') || 'none'}${cs.news ? `, news ±${cs.newsMin} min` : ''}. Ready = correction held and the small-TF structure shifted: the next break of the LOI is the entry. "plan" levels are where the entry / stop would be (stop = correction swing so far). Record = this asset's own closed ICC trades on the loaded history (gross). Closed bars only; nothing is traded.</div>
      <table class="ics-table"><thead><tr><th>Asset</th><th>Price</th><th>ICC (${esc(tfLabel(S.tf))})</th><th>Entry / Stop / Target</th><th>${esc(tfLabel(cs.p.htfMs))} / ${esc(tfLabel(cs.p.structMs))}</th><th>Record</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map(
                (r) =>
                  `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="ics-muted">${esc(r.info.name)}</div>` : ''}${multiFeeds() ? `<div class="ics-muted">${esc(feedName(r.kind))}</div>` : ''}</td><td>${fmtP(r.hit?.price)}${r.hit?.distLoiAtr !== undefined && r.hit.stage !== 'done' ? `<div class="ics-muted">${r.hit.distLoiAtr.toFixed(1)} ATR from LOI</div>` : ''}</td><td>${stageCell(r)}</td><td>${levelsCell(r)}</td><td>${r.hit ? `${trendTxt(r.hit.trend.htf)} / ${trendTxt(r.hit.trend.struct)}` : ''}</td><td>${recordCell(r)}</td><td><button data-ics="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open the chart with ICC on">📈</button></td></tr>`,
              )
              .join('')
          : `<tr><td colspan="7" class="ics-muted">${rows.length ? (running ? 'Scanning…' : 'No asset matches — pick another “Show” filter.') : S.source === 'list' && !parseWatchlist(S.list).length ? 'Type your symbols above, then press Scan.' : 'Press Scan.'}</td></tr>`
      }
      </tbody></table>
    </div>`;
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
      if (ac.signal.aborted) {
        if (running === ac) running = undefined;
        if (!running && /^(Loading|Refreshing)/.test(progress)) progress = 'Stopped.';
        render();
        return;
      }
      failedFeeds = uni.failed;
      // A refresh keeps the old row on screen until its new result is in.
      rows = uni.markets.map(({ kind, info }) => (auto ? (prevRows.get(marketKey(kind, info.symbol)) ?? { kind, info }) : { kind, info }));
      const cs = iccSettings();
      const params: Partial<IccParams> = { ...cs.p, blackouts: await loadNews() };
      const { tf } = S;
      const nBars = Math.min(3000, Math.max(800, Math.ceil((cs.p.htfMs * 60) / tf)));
      const grid = new PriceGrid(1);
      let done = 0;
      let next = 0;
      const found: Array<{ symbol: string; hit: IccScanHit; fp?: readonly FootprintBar[] }> = [];
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const idx = next++;
          const { kind, info } = rows[idx];
          const r: Row = { kind, info };
          try {
            const feed = createFeed(kind, info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchBarsT(feed, tf, grid, nBars, ac.signal);
            const bars = toBars(fp.slice(0, -1)); // closed bars only
            if (bars.length < 60) throw new Error('not enough history');
            r.hit = iccScanBars(bars, params);
            r.hit.price = fp[fp.length - 1]?.close ?? r.hit.price;
            found.push({ symbol: marketKey(kind, info.symbol), hit: r.hit, fp });
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          if (ac.signal.aborted) return;
          rows[idx] = r;
          done++;
          progressAt = Date.now();
          progress = `${done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (!ac.signal.aborted) {
        // Each market's candles, for its alert's chart image.
        const fpOf = new Map(found.map((f) => [f.symbol, f.fp]));
        seedFirstSightings(seen, found);
        const changes = iccStageAlerts(seen, found, S.alertLevel);
        if (S.alerts && !app.replaying)
          for (const c of changes) {
            const mk = splitMarketKey(c.symbol);
            app.pushEvent({ ts: Date.now(), level: c.hit.stage === 'open' || c.hit.stage === 'ready' ? 'signal' : 'info', text: iccAlertText(mk.symbol, tfLabel(tf), c.hit) , market: { symbol: mk.symbol, feed: mk.kind, tfMs: tf, key: `ICC scan|${c.symbol}|${tf}|${seen.get(c.symbol) ?? ''}`, indicator: { btnId: 'iccBtn', onClass: 'icc-on' }, image: marketImage({ kind: mk.kind, symbol: mk.symbol, feedLabel: feedName(mk.kind), tfMs: tf, bars: fpOf.get(c.symbol), hit: { dir: c.hit.dir, marks: c.hit.marks } }) } });
          }
        lastScan = Date.now();
      }
      // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
      if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
      const failed = rows.filter((r) => r.err).length;
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets${kinds.length > 1 ? ` on ${kinds.length} feeds` : ''}${failedFeeds.length ? ` (no symbol list: ${failedFeeds.map((f) => feedName(f.kind)).join(', ')})` : ''} · ${tfLabel(tf)}${failed ? ` · ${failed} without data` : ''}${S.auto ? ` · ${autoText(S.auto)}` : ''}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
    scannerChanged();
  };

  // Live: rescan every S.auto minutes (also with the window closed, so the alerts keep coming).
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
        o.textContent = tfLabel(S.tf);
        tfSel.appendChild(o);
      }
      tfSel.value = String(S.tf);
    }
    const btn = document.getElementById('iccBtn');
    if (btn && !btn.classList.contains('icc-on')) btn.click();
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-ics]')?.dataset.ics;
    // The watchlist saves as you type and never re-renders (a re-render on its blur would replace the window mid-render).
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
      } else if (act === 'source') {
        S.source = val === 'list' ? 'list' : 'market';
        reset('');
      } else if (act === 'feed') {
        const c = t as HTMLInputElement;
        S.feeds = toggleFeed(S.feeds, c.value, c.checked);
        running?.abort();
        running = undefined;
        rows = [];
        progress = 'Feeds changed — press Scan (or wait for Auto refresh).';
        lastScan = 0;
      } else if (act === 'max') S.max = Number(val);
      else if (act === 'filter') S.filter = iccScanShowOf(val);
      else if (act === 'auto') S.auto = Number(val);
      else if (act === 'alerts') S.alerts = (t as HTMLInputElement).checked;
      else if (act === 'alertLevel') S.alertLevel = val as IccAlertLevel;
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
    } else if (act === 'view') view(t.closest<HTMLElement>('[data-sym]')!.dataset.kind || kindNow(), t.closest<HTMLElement>('[data-sym]')!.dataset.sym!);
  };

  if (!document.getElementById('ics-style')) {
    const st = document.createElement('style');
    st.id = 'ics-style';
    st.textContent = `.ics-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.ics-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.ics-bar label{display:flex;gap:4px;align-items:center}
.ics-win textarea{width:100%;box-sizing:border-box;font:inherit;resize:vertical}
.ics-go{background:#2ea8ff;color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.ics-sum,.ics-note{color:var(--muted,#a8957d)}.ics-note{font-size:11px;line-height:1.35}.ics-warn{color:#f2b705;font-size:11px}
.ics-table{width:100%;border-collapse:collapse}.ics-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.ics-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.ics-table td:last-child{width:1%}.ics-table button{cursor:pointer;padding:2px 6px}
.ics-buy{color:#26a69a}.ics-sell{color:#ef5350}.ics-open{color:#26a69a;font-weight:600}.ics-ready{color:#f2b705;font-weight:600}.ics-muted{color:var(--muted,#a8957d);font-size:11px}`;
    document.head.append(st);
  }
  // Tools → Notifications → Monitor → Strategy scanners: the same settings as this window.
  // Settings changed in another tab / device / the alert engine's copy: follow them live.
  watchStoredSettings([KEY], () => {
    const before = (S.feeds ?? []).join('|');
    let saved: Partial<ScanSettings> = {};
    try {
      saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings>;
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
    key: 'icc-scan',
    title: 'ICC scan',
    strategy: 'ICC',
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
    filter: () => ({ label: 'Alert on', choices: [['any', 'every stage'], ['ready', 'ready + entries'], ['open', 'entries only']], value: S.alertLevel }),
    setFilter: (v) => {
      S.alertLevel = v === 'any' || v === 'open' ? v : 'ready';
      save();
      render();
      scannerChanged();
    },
  });
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'icc-scan',
        title: '🔎 ICC scan',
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
  // Follow the chart's market while idle (market mode: the list is per venue).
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

  // ── Ribbon: "ICC scan" next to the ICC button (mountIcc made the group) ──
  const iccBtn = document.getElementById('iccBtn');
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.id = 'iccScanBtn';
  btn.title = 'ICC on many assets: indications, corrections, ready setups (shift ✓) and continuation entries, with entry / stop / target; auto refresh and alerts';
  btn.innerHTML = '<span>🔎</span>ICC scan';
  btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'icc-scan' } })));
  if (iccBtn) iccBtn.after(btn);
}
