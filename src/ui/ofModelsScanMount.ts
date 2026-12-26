/**
 * OF Models scan — Indicators & Strategies → OF Models → 🔎 OF scan: the Order-Flow Models engine
 * (src/indicators/orderflowModels.ts, glue in src/indicators/ofModelsScan.ts) on many markets at once, with the
 * indicator's saved settings (trademax.ofModels.v1: models, gate, σ bands, R:R, session). Per market: the condition
 * (Balance / Trend), the most actionable setup (entry triggered · in trade → forming, the next candle confirms → last
 * finished), entry / stop / target / R:R and the market's own record. Auto refresh + alerts (one per setup per stage)
 * through the notification outbox as "OF Models"; each alert carries its own chart image (VWAP / bands, previous value
 * area, entry / SL / TP from their candles). 📈 opens the market on the chart with OF Models on. Signals only.
 *
 * Usage (main.ts, after mountOfModels): mountOfModelsScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { TIMEFRAMES } from '../core/timeframes';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { parseWatchlist } from '../indicators/iccScan';
import { OF_MODEL_LABEL, type OfBar, type OfModel } from '../indicators/orderflowModels';
import {
  condPasses,
  OF_ALERT_STAGES,
  OF_COND_FILTERS,
  OF_SCAN_SHOW,
  OF_STAGE_RANK,
  OF_STAGE_TEXT,
  ofScanAlertText,
  ofScanBars,
  ofScanShowOf,
  ofScanShows,
  ofStageAlerts,
  type OfAlertStages,
  type OfCondFilter,
  type OfScanHit,
  type OfScanShow,
} from '../indicators/ofModelsScan';
import { vpSessionSpec } from '../indicators/vwapProfile';
import { marketImage } from '../notify/scanChart';
import { registerScanner, scannerChanged } from '../notify/scanners';
import { loadOfModelsUi } from './ofModelsMount';
import {
  autoScanDue,
  autoSelectHtml,
  autoText,
  ensureScanFeedsStyle,
  feedsPickerHtml,
  fetchBarsT,
  marketKey,
  marketUniverse,
  maxSelectHtml,
  scanFeedChoices,
  scanFeedsOf,
  seedFirstSightings,
  selectChartFeed,
  splitMarketKey,
  STALL_MS,
  toggleFeed,
  watchStoredSettings,
} from './scanFeeds';

export const OF_SCAN_KEY = 'trademax.ofModelsScan.v1';
const M = 60_000;
const H = 3_600_000;
const TFS = TIMEFRAMES;
export interface OfScanSettings {
  tf: number;
  source: 'market' | 'list';
  list: string;
  max: number;
  show: OfScanShow;
  auto: number;
  alerts: boolean;
  /** Which stages alert: forming + entries, only setups not in trade yet, entries only. */
  alertStages: OfAlertStages;
  /** Models that alert (the scan itself runs the models the indicator has on). */
  models: Record<OfModel, boolean>;
  condition: OfCondFilter;
  /** Feeds to scan (none = the chart's feed). */
  feeds?: string[];
}
export const OF_SCAN_DEFAULTS: OfScanSettings = {
  tf: 15 * M,
  source: 'market',
  list: '',
  max: 40,
  show: 'active',
  auto: 0,
  alerts: true,
  alertStages: 'all',
  models: { m1: true, m2: true, m3: true },
  condition: 'any',
};

/** The saved scanner settings merged over the defaults (unknown choices repaired). */
export function loadOfScanSettings(raw: string | null): OfScanSettings {
  let s: Partial<OfScanSettings> = {};
  try {
    s = JSON.parse(raw ?? '{}') as Partial<OfScanSettings>;
  } catch {
    /* defaults */
  }
  const out: OfScanSettings = { ...OF_SCAN_DEFAULTS, ...s, models: { ...OF_SCAN_DEFAULTS.models, ...(s.models ?? {}) } };
  out.show = ofScanShowOf(out.show);
  if (!OF_ALERT_STAGES.some(([k]) => k === out.alertStages)) out.alertStages = 'all';
  if (!OF_COND_FILTERS.some(([k]) => k === out.condition)) out.condition = 'any';
  return out;
}

interface Row {
  kind: string;
  info: SymbolInfo;
  hit?: OfScanHit;
  err?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? (ms % H === 0 ? `${ms / H}H` : `${ms / M}m`);
const fmtTime = (t: number | undefined) => {
  if (t === undefined) return '';
  const d = new Date(t);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${hm}`;
};
const decOf = (price: number) => (Math.abs(price) >= 1000 ? 2 : Math.abs(price) >= 10 ? 3 : 5);

export function mountOfModelsScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const S: OfScanSettings = loadOfScanSettings(localStorage.getItem(OF_SCAN_KEY));
  const save = () => {
    try {
      localStorage.setItem(OF_SCAN_KEY, JSON.stringify(S));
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
  let alerted = new Set<string>();
  let failedFeeds: Array<{ kind: string; error: string }> = [];
  const startedAt = Date.now();
  ensureScanFeedsStyle();
  const feedName = (k: string) => scanFeedChoices().find(([v]) => v === k)?.[1] ?? k;
  const multiFeeds = () => new Set(rows.map((r) => r.kind)).size > 1;
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  // History candles: OHLCV only (their footprint rows are on the fetch grid, not the profile's) → delta estimated.
  const toBars = (bs: readonly FootprintBar[]): OfBar[] => bs.map((b) => ({ start: b.start, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, approx: true }));
  const reset = (why: string) => {
    running?.abort();
    running = undefined;
    rows = [];
    seen = new Map();
    progress = why;
  };

  const condCell = (r: Row) => {
    const c = r.hit?.condition;
    if (!c) return '<span class="ofs-muted">—</span>';
    const cls = c.kind === 'balance' ? 'ofs-bal' : c.kind === 'trendUp' ? 'ofs-buy' : c.kind === 'trendDown' ? 'ofs-sell' : 'ofs-muted';
    return `<span class="${cls}">${esc(c.text)}</span>`;
  };
  const stageCell = (r: Row) => {
    if (r.err) return `<span class="ofs-muted">${esc(r.err)}</span>`;
    const h = r.hit;
    if (!h) return '<span class="ofs-muted">…</span>';
    if (h.stage === 'none') return `<span class="ofs-muted">${OF_STAGE_TEXT.none}</span>`;
    const side = h.dir === 1 ? '<b class="ofs-buy">LONG</b>' : '<b class="ofs-sell">SHORT</b>';
    const s = h.setup;
    const txt = h.stage === 'done' && s ? `${OF_STAGE_TEXT.done} (${s.outcome === 'win' ? `+${s.rWin.toFixed(2)}R` : '−1R'})` : OF_STAGE_TEXT[h.stage];
    const cls = h.stage === 'live' ? 'ofs-open' : h.stage === 'pending' ? 'ofs-ready' : '';
    const age = h.barsAgo !== undefined ? (h.barsAgo === 0 ? 'last bar' : `${h.barsAgo} bar${h.barsAgo === 1 ? '' : 's'} ago`) : '';
    return `${side} ${h.model ? esc(OF_MODEL_LABEL[h.model]) : ''}<div><span class="${cls}">${esc(txt)}</span></div><div class="ofs-muted">${esc(h.text)}</div><div class="ofs-muted">${esc(fmtTime(h.at))}${age ? ` · ${age}` : ''}</div>`;
  };
  const levelsCell = (r: Row) => {
    const s = r.hit?.setup;
    if (!s || r.hit?.stage !== 'live') return '<span class="ofs-muted">—</span>';
    const d = decOf(s.entry);
    return `Entry ${s.entry.toFixed(d)} · SL ${s.stop.toFixed(d)}<div>TP ${s.target.toFixed(d)}${s.target2 !== undefined ? ` · T2 ${s.target2.toFixed(d)}` : ''} · R:R 1:${s.rWin.toFixed(2)}</div>`;
  };
  const recordCell = (r: Row) => {
    const rec = r.hit?.record;
    if (!rec || !rec.trades) return '<span class="ofs-muted">—</span>';
    return `${((rec.wins / rec.trades) * 100).toFixed(0)} % · ${rec.netR >= 0 ? '+' : ''}${rec.netR.toFixed(1)}R<div class="ofs-muted">${rec.trades} setups</div>`;
  };

  const render = () => {
    if (!bodies.size) return;
    const done = rows.filter((r) => r.hit);
    const rank = (r: Row) => (r.hit ? OF_STAGE_RANK[r.hit.stage] : r.err ? 20 : 10);
    const shown = [...rows].sort((a, b) => rank(a) - rank(b) || (b.hit?.at ?? 0) - (a.hit?.at ?? 0)).filter((r) => ofScanShows(r.hit, S.show));
    const n = (st: OfScanHit['stage']) => done.filter((r) => r.hit!.stage === st).length;
    const bal = done.filter((r) => condPasses(r.hit!.condition, 'balance')).length;
    const trend = done.filter((r) => condPasses(r.hit!.condition, 'trend')).length;
    const mchk = (m: OfModel) => `<label><input type="checkbox" data-ofs="model" value="${m}"${S.models[m] ? ' checked' : ''}> ${esc(OF_MODEL_LABEL[m])}</label>`;
    const html = `<div class="ofs-win">
      <div class="ofs-bar">${feedsPickerHtml('ofs', S.feeds, kindNow())}
        <label>TF <select data-ofs="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Assets <select data-ofs="source"><option value="market"${S.source === 'market' ? ' selected' : ''}>Market top</option><option value="list"${S.source === 'list' ? ' selected' : ''}>My watchlist</option></select></label>
        ${S.source === 'market' ? maxSelectHtml('ofs', S.max) : ''}
        <label>Show <select data-ofs="show">${OF_SCAN_SHOW.map(([v, l]) => `<option value="${v}"${v === S.show ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        ${running ? '<button data-ofs="stop">■ Stop</button>' : '<button data-ofs="scan" class="ofs-go">Scan</button>'}
      </div>
      ${S.source === 'list' ? `<textarea data-ofs="list" rows="2" placeholder="Symbols of the ${esc(kindNow())} feed, e.g. frxEURUSD, frxXAUUSD">${esc(S.list)}</textarea>` : ''}
      <div class="ofs-bar">
        <label>Auto refresh ${autoSelectHtml('ofs', S.auto)}</label>
        <label><input type="checkbox" data-ofs="alerts"${S.alerts ? ' checked' : ''}> Alerts on</label>
        <label>Alert on <select data-ofs="alertStages">${OF_ALERT_STAGES.map(([v, l]) => `<option value="${v}"${v === S.alertStages ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Condition <select data-ofs="condition">${OF_COND_FILTERS.map(([v, l]) => `<option value="${v}"${v === S.condition ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      </div>
      <div class="ofs-bar"><span class="ofs-muted">Alert models:</span>${mchk('m1')}${mchk('m2')}${mchk('m3')}${lastScan ? `<span class="ofs-muted">last scan ${esc(fmtTime(lastScan))}</span>` : ''}</div>
      <div class="ofs-muted">${esc(progress)}${done.length && !running ? ` · ${n('live')} in trade · ${n('pending')} forming · ${bal} balance · ${trend} trend · ${shown.length} shown` : ''}</div>
      <div class="ofs-note">Your OF Models settings apply (models on/off, market-condition gate, σ bands, minimum R:R, stops, session — right-click the OF Models button). History candles carry no order flow here, so Δ / CVD is estimated from each candle. Liquidity = psychological + previous-session levels. Record = this market's own setups on the loaded history (gross). Closed candles only; nothing is traded. One alert per setup per stage.</div>
      <table class="ofs-table"><thead><tr><th>Market</th><th>Price</th><th>Condition</th><th>Model · stage (${esc(tfLabel(S.tf))})</th><th>Entry / SL / TP</th><th>Record</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map(
                (r) =>
                  `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="ofs-muted">${esc(r.info.name)}</div>` : ''}${multiFeeds() ? `<div class="ofs-muted">${esc(feedName(r.kind))}</div>` : ''}</td><td>${r.hit && Number.isFinite(r.hit.price) ? r.hit.price.toFixed(decOf(r.hit.price)) : '—'}</td><td>${condCell(r)}</td><td>${stageCell(r)}</td><td>${levelsCell(r)}</td><td>${recordCell(r)}</td><td><button data-ofs="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open the chart with OF Models on">📈</button></td></tr>`,
              )
              .join('')
          : `<tr><td colspan="7" class="ofs-muted">${rows.length ? (running ? 'Scanning…' : 'No market matches — pick another “Show” filter.') : S.source === 'list' && !parseWatchlist(S.list).length ? 'Type your symbols above, then press Scan.' : 'Press Scan.'}</td></tr>`
      }
      </tbody></table></div>`;
    for (const b of bodies) b.innerHTML = html;
  };

  let progressAt = 0;
  const scan = async (auto = false) => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    progressAt = Date.now();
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
      rows = uni.markets.map(({ kind, info }) => (auto ? (prevRows.get(marketKey(kind, info.symbol)) ?? { kind, info }) : { kind, info }));
      const ui = loadOfModelsUi();
      const spec = vpSessionSpec(ui.session, { tz: app.cfg.strategy.tz, sessionStart: app.cfg.strategy.sessionStart }, { tz: ui.customTz, start: ui.customStart, hours: ui.customHours });
      const { tf } = S;
      const grid = new PriceGrid(1);
      let done = 0;
      let next = 0;
      const found: Array<{ symbol: string; hit: OfScanHit; fp?: readonly FootprintBar[] }> = [];
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const idx = next++;
          const { kind, info } = rows[idx];
          const r: Row = { kind, info };
          try {
            const feed = createFeed(kind, info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchBarsT(feed, tf, grid, 1500, ac.signal);
            const bars = toBars(fp.slice(0, -1));
            if (bars.length < 120) throw new Error('not enough history');
            r.hit = ofScanBars(bars, spec, { vp: ui.p, of: ui.of });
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
          await new Promise((res) => setTimeout(res, 120));
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      if (!ac.signal.aborted) {
        const fpOf = new Map(found.map((f) => [f.symbol, f.fp]));
        seedFirstSightings(seen, found);
        const changes = ofStageAlerts(seen, alerted, found, { stages: S.alertStages, models: S.models, condition: S.condition });
        if (S.alerts && !app.replaying)
          for (const c of changes) {
            const mk = splitMarketKey(c.symbol);
            app.pushEvent({
              ts: Date.now(),
              level: 'signal',
              text: ofScanAlertText(mk.symbol, tfLabel(tf), c.hit),
              market: {
                symbol: mk.symbol,
                feed: mk.kind,
                tfMs: tf,
                key: `OF Models scan|${c.symbol}|${tf}|${c.hit.key}`,
                indicator: { btnId: 'ofModelsBtn', onClass: 'ofm-on' },
                image: marketImage({ kind: mk.kind, symbol: mk.symbol, feedLabel: feedName(mk.kind), tfMs: tf, bars: fpOf.get(c.symbol), hit: { dir: c.hit.dir, marks: c.hit.marks } }),
              },
            });
          }
        lastScan = Date.now();
      }
      // Stopped by a newer pass or a settings change: the text and the rows are theirs now.
      if (ac.signal.aborted && running !== ac && (running || !rows.length)) return;
      const failed = rows.filter((r) => r.err).length;
      progress = ac.signal.aborted
        ? `Stopped ${done}/${rows.length}`
        : `${rows.length} markets${kinds.length > 1 ? ` on ${kinds.length} feeds` : ''}${failedFeeds.length ? ` (no symbol list: ${failedFeeds.map((f) => feedName(f.kind)).join(', ')})` : ''} · ${tfLabel(tf)}${failed ? ` · ${failed} without data` : ''}${S.auto ? ` · ${autoText(S.auto)}` : ''}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
    scannerChanged();
  };

  setInterval(() => {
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
    const b = document.getElementById('ofModelsBtn');
    if (b && !b.classList.contains('ofm-on')) b.click();
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-ofs]')?.dataset.ofs;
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
      else if (act === 'show') S.show = ofScanShowOf(val);
      else if (act === 'auto') S.auto = Number(val);
      else if (act === 'alerts') S.alerts = (t as HTMLInputElement).checked;
      else if (act === 'alertStages') S.alertStages = OF_ALERT_STAGES.some(([k]) => k === val) ? (val as OfAlertStages) : 'all';
      else if (act === 'condition') S.condition = OF_COND_FILTERS.some(([k]) => k === val) ? (val as OfCondFilter) : 'any';
      else if (act === 'model') {
        const c = t as HTMLInputElement;
        S.models = { ...S.models, [c.value as OfModel]: c.checked };
      } else return;
      save();
      render();
      scannerChanged();
      return;
    }
    if (act === 'scan') void scan();
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') view(t.closest<HTMLElement>('[data-sym]')!.dataset.kind || kindNow(), t.closest<HTMLElement>('[data-sym]')!.dataset.sym!);
  };

  if (!document.getElementById('ofs-style')) {
    const st = document.createElement('style');
    st.id = 'ofs-style';
    st.textContent = `.ofs-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.ofs-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.ofs-bar label{display:flex;gap:4px;align-items:center}
.ofs-win textarea{width:100%;box-sizing:border-box;font:inherit;resize:vertical}
.ofs-go{background:#2ea8ff;color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.ofs-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}
.ofs-table{width:100%;border-collapse:collapse}.ofs-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.ofs-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.ofs-table td:last-child{width:1%}.ofs-table button{cursor:pointer;padding:2px 6px}
.ofs-buy{color:#26a69a}.ofs-sell{color:#ef5350}.ofs-bal{color:#5b8def}.ofs-open{color:#26a69a;font-weight:600}.ofs-ready{color:#f2b705;font-weight:600}.ofs-muted{color:var(--muted,#a8957d);font-size:11px}`;
    document.head.append(st);
  }
  // Settings changed in another tab / device / the web alert engine's copy: follow them live.
  watchStoredSettings([OF_SCAN_KEY], () => {
    const before = (S.feeds ?? []).join('|');
    Object.assign(S, loadOfScanSettings(localStorage.getItem(OF_SCAN_KEY)));
    if ((S.feeds ?? []).join('|') !== before) {
      running?.abort();
      running = undefined;
      rows = [];
      lastScan = 0;
    }
    render();
    scannerChanged();
  });
  // Tools → Notifications → Monitor → Strategy scanners: the same settings as this window.
  registerScanner({
    key: 'of-models-scan',
    title: 'OF Models scan',
    strategy: 'OF Models',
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
    filter: () => ({ label: 'Alert on', choices: OF_ALERT_STAGES, value: S.alertStages }),
    setFilter: (v) => {
      S.alertStages = OF_ALERT_STAGES.some(([k]) => k === v) ? (v as OfAlertStages) : 'all';
      save();
      render();
      scannerChanged();
    },
  });
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'of-models-scan',
        title: '🔎 OF Models scan — market condition · failed auction · liquidity sweep · 2σ fade',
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
        alerted = new Set();
        lastScan = 0;
      }
      render();
    }
  }, 1000);

  // ── Ribbon: "OF scan" next to the OF Models button ──
  const ob = document.getElementById('ofModelsBtn');
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.id = 'ofModelsScanBtn';
  btn.title = 'Order-Flow Models on many markets: market condition, setups forming and entries triggered with entry / SL / TP and R:R; auto refresh and alerts';
  btn.innerHTML = '<span>🔎</span>OF scan';
  btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'of-models-scan' } })));
  if (ob) ob.after(btn);
}
