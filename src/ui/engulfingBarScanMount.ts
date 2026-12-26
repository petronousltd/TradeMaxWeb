/**
 * EB Play scan — Indicators & Strategies → EB Play → 🔎 EB scan: the Engulfing Bar Play engine
 * (src/indicators/engulfingBar.ts, glue in src/indicators/engulfingBarScan.ts) on many assets at once, with the user's
 * saved EB Play settings (trademax.engulf.v1). Per asset: the most actionable setup (filled and in trade → a fresh
 * engulfing bar with its limit waiting in the 0.25–0.5 band → last finished), the EB high / low, entry / stop / target /
 * RR, how far price is from the entry in pips, and the asset's own record (how often the next candle reached 0.25, win %,
 * total R). Auto refresh + alerts on stage changes. 📈 opens the asset on the chart with EB Play on. Signals only.
 *
 * Usage (main.ts, after mountEngulfingBar): mountEngulfingBarScan({ app });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { PriceGrid } from '../core/types';
import { createFeed } from '../feeds/registry';
import type { SymbolInfo } from '../feeds/symbols';
import { registerScanner, scannerChanged } from '../notify/scanners';
import { marketImage } from '../notify/scanChart';
import { autoScanDue, autoSelectHtml, fetchBarsT, seedFirstSightings, STALL_MS, watchStoredSettings, autoText, ensureScanFeedsStyle, feedsPickerHtml, marketKey, marketUniverse, maxSelectHtml, scanFeedChoices, scanFeedsOf, selectChartFeed, splitMarketKey, toggleFeed } from './scanFeeds';
import type { AlcBar } from '../indicators/alchemist';
import { parseWatchlist } from '../indicators/iccScan';
import { ENGULF_DEFAULTS, EngulfParams } from '../indicators/engulfingBar';
import { EngulfScanHit, engulfScanBars, engulfStageAlerts, ENGULF_STAGE_RANK, ENGULF_STAGE_TEXT, ENGULF_SCAN_SHOW, engulfScanShows, engulfScanShowOf, EngulfScanShow } from '../indicators/engulfingBarScan';
import { priceDecimals } from '../indicators/sniperDemand';
import { TIMEFRAMES } from '../core/timeframes';

const KEY = 'trademax.engulfScan.v1';
const M = 60_000;
const H = 3_600_000;
const TFS = TIMEFRAMES;
/** The "Show" display filter (pure, in ../indicators/engulfingBarScan.ts): rules passed so far, side. */
type Filter = EngulfScanShow;
const FILTERS = ENGULF_SCAN_SHOW;
interface ScanSettings {
  tf: number;
  source: 'market' | 'list';
  list: string;
  max: number;
  filter: Filter;
  auto: number;
  alerts: boolean;
  entriesOnly: boolean;
  /** Feeds to scan (none = the chart\'s feed). */
  feeds?: string[];
}
const DEFAULTS: ScanSettings = { tf: H, source: 'market', list: '', max: 80, filter: 'all', auto: 0, alerts: true, entriesOnly: false };
interface Row {
  kind: string;
  info: SymbolInfo;
  hit?: EngulfScanHit;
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
const fR = (r: number | undefined) => (r === undefined ? '' : ` ${r >= 0 ? '+' : ''}${r.toFixed(2)}R`);
function engulfSettings(): EngulfParams {
  try {
    const raw = JSON.parse(localStorage.getItem('trademax.engulf.v1') ?? '{}') as { p?: Partial<EngulfParams> };
    return { ...ENGULF_DEFAULTS, ...(raw.p ?? {}) };
  } catch {
    return { ...ENGULF_DEFAULTS };
  }
}

export function mountEngulfingBarScan(ctx: { app: OrderflowApp }): void {
  const { app } = ctx;
  const S: ScanSettings = (() => {
    try {
      return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<ScanSettings>) };
    } catch {
      return { ...DEFAULTS };
    }
  })();
  S.filter = engulfScanShowOf(S.filter); // a stored choice this version does not know → Every asset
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
  const pass = (r: Row): boolean => engulfScanShows(r.hit, S.filter);
  const stageCell = (r: Row) => {
    if (r.err) return `<span class="ebs-muted">${esc(r.err)}</span>`;
    const h = r.hit;
    if (!h) return '<span class="ebs-muted">…</span>';
    const s = h.setup;
    if (!s) return `<span class="ebs-muted">${ENGULF_STAGE_TEXT.none}</span>`;
    const side = s.dir === 1 ? '<b class="ebs-buy">BULL EB</b>' : '<b class="ebs-sell">BEAR EB</b>';
    const txt = h.stage === 'done' ? `${ENGULF_STAGE_TEXT.done} (${s.status}${fR(s.r)})` : ENGULF_STAGE_TEXT[h.stage];
    const cls = h.stage === 'open' ? 'ebs-open' : h.stage === 'pending' ? 'ebs-ready' : '';
    const age = h.barsAgo !== undefined ? (h.barsAgo === 0 ? 'last bar' : `${h.barsAgo} bar${h.barsAgo === 1 ? '' : 's'} ago`) : '';
    return `${side} <span class="${cls}">${esc(txt)}</span><div class="ebs-muted">${esc(fmtTime(h.at))}${age ? ` · ${age}` : ''}</div>`;
  };
  const levelsCell = (r: Row) => {
    const s = r.hit?.setup;
    if (!s) return '<span class="ebs-muted">—</span>';
    const d = priceDecimals(r.hit!.pip);
    const lv = `<div class="ebs-muted">EB ${s.hi.toFixed(d)} / ${s.lo.toFixed(d)}</div>`;
    if (r.hit?.stage === 'done') return lv;
    return `Entry ${s.entry.toFixed(d)} · SL ${s.stop.toFixed(d)}<div>TP ${s.target.toFixed(d)} · RR ${s.rr.toFixed(2)}</div>${lv}`;
  };
  const recordCell = (r: Row) => {
    const st = r.hit?.stats;
    if (!st || !st.setups) return '<span class="ebs-muted">—</span>';
    return `${st.reach25Pct.toFixed(0)} % → 0.25 · ${st.playedPct.toFixed(0)} % played<div class="ebs-muted">${st.setups} EBs · ${st.trades ? `${st.winRate.toFixed(0)} % win · ${st.totalR >= 0 ? '+' : ''}${st.totalR.toFixed(1)}R` : 'no trades'}</div>`;
  };

  const render = () => {
    if (!bodies.size) return;
    const done = rows.filter((r) => r.hit);
    const rank = (r: Row) => (r.hit ? ENGULF_STAGE_RANK[r.hit.stage] : r.err ? 20 : 10);
    const shown = [...rows].sort((a, b) => rank(a) - rank(b) || (a.hit?.distPips ?? 1e9) - (b.hit?.distPips ?? 1e9)).filter(pass);
    const n = (st: EngulfScanHit['stage']) => done.filter((r) => r.hit!.stage === st).length;
    const html = `<div class="ebs-win">
      <div class="ebs-bar">${feedsPickerHtml('ebs', S.feeds, kindNow())}
        <label>TF <select data-ebs="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Assets <select data-ebs="source"><option value="market"${S.source === 'market' ? ' selected' : ''}>Market top</option><option value="list"${S.source === 'list' ? ' selected' : ''}>My watchlist</option></select></label>
        ${S.source === 'market' ? maxSelectHtml('ebs', S.max) : ''}
        <label>Show <select data-ebs="filter">${FILTERS.map(([v, l]) => `<option value="${v}"${v === S.filter ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        ${running ? '<button data-ebs="stop">■ Stop</button>' : '<button data-ebs="scan" class="ebs-go">Scan</button>'}
      </div>
      ${S.source === 'list' ? `<textarea data-ebs="list" rows="2" placeholder="Symbols of the ${esc(kindNow())} feed, e.g. frxEURUSD, frxGBPUSD">${esc(S.list)}</textarea>` : ''}
      <div class="ebs-bar">
        <label>Auto refresh ${autoSelectHtml('ebs', S.auto)}</label>
        <label><input type="checkbox" data-ebs="alerts"${S.alerts ? ' checked' : ''}> Alerts on</label>
        <label><input type="checkbox" data-ebs="entriesOnly"${S.entriesOnly ? ' checked' : ''}> fills only</label>
        ${lastScan ? `<span class="ebs-muted">last scan ${esc(fmtTime(lastScan))}</span>` : ''}
      </div>
      <div class="ebs-muted">${esc(progress)}${done.length && !running ? ` · ${n('open')} in trade · ${n('pending')} fresh EBs · ${shown.length} shown` : ''}</div>
      <div class="ebs-note">Your EB Play settings apply (right-click the EB Play button). A fresh EB's limit lives only during the next candle. "→ 0.25" = how often this asset's next candle retraced to 0.25; "played" = manipulated into 0.25–0.75, then broke the EB extreme. Closed bars only; nothing is traded.</div>
      <table class="ebs-table"><thead><tr><th>Asset</th><th>Price</th><th>EB Play (${esc(tfLabel(S.tf))})</th><th>Entry / SL / TP</th><th>Record</th><th></th></tr></thead><tbody>
      ${
        shown.length
          ? shown
              .map(
                (r) =>
                  `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="ebs-muted">${esc(r.info.name)}</div>` : ''}${multiFeeds() ? `<div class="ebs-muted">${esc(feedName(r.kind))}</div>` : ''}</td><td>${r.hit && Number.isFinite(r.hit.price) ? r.hit.price.toFixed(priceDecimals(r.hit.pip)) : '—'}${r.hit?.distPips !== undefined && r.hit.stage === 'pending' ? `<div class="ebs-muted">${r.hit.distPips.toFixed(1)} pips from entry</div>` : ''}</td><td>${stageCell(r)}</td><td>${levelsCell(r)}</td><td>${recordCell(r)}</td><td><button data-ebs="view" data-kind="${esc(r.kind)}" data-sym="${esc(r.info.symbol)}" title="Open the chart with EB Play on">📈</button></td></tr>`,
              )
              .join('')
          : `<tr><td colspan="6" class="ebs-muted">${rows.length ? (running ? 'Scanning…' : 'No asset matches — pick another “Show” filter.') : S.source === 'list' && !parseWatchlist(S.list).length ? 'Type your symbols above, then press Scan.' : 'Press Scan.'}</td></tr>`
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
      if (ac.signal.aborted) {
        if (running === ac) running = undefined;
        if (!running && /^(Loading|Refreshing)/.test(progress)) progress = 'Stopped.';
        render();
        return;
      }
      failedFeeds = uni.failed;
      rows = uni.markets.map(({ kind, info }) => (auto ? (prevRows.get(marketKey(kind, info.symbol)) ?? { kind, info }) : { kind, info }));
      const params = engulfSettings();
      const { tf } = S;
      const grid = new PriceGrid(1);
      let done = 0;
      let next = 0;
      const found: Array<{ symbol: string; hit: EngulfScanHit; fp?: readonly FootprintBar[] }> = [];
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
            if (bars.length < 20) throw new Error('not enough history');
            r.hit = engulfScanBars(bars, info.symbol, params);
            r.hit.price = fp[fp.length - 1]?.close ?? r.hit.price;
            if (r.hit.setup && Number.isFinite(r.hit.price)) r.hit.distPips = Math.abs(r.hit.price - r.hit.setup.entry) / r.hit.pip;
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
        // Each market's candles, for its alert's chart image.
        const fpOf = new Map(found.map((f) => [f.symbol, f.fp]));
        seedFirstSightings(seen, found);
        const changes = engulfStageAlerts(seen, found, S.entriesOnly);
        if (S.alerts && !app.replaying)
          for (const c of changes) {
            const mk = splitMarketKey(c.symbol);
            const s = c.hit.setup!;
            const d = priceDecimals(c.hit.pip);
            app.pushEvent({
              ts: Date.now(),
              level: c.hit.stage === 'done' ? 'info' : 'signal',
              text: `EB scan · ${mk.symbol} ${tfLabel(tf)} · ${s.dir === 1 ? 'BULL EB' : 'BEAR EB'} ${c.hit.stage === 'done' ? `${s.status}${fR(s.r)}` : ENGULF_STAGE_TEXT[c.hit.stage]} · entry ${s.entry.toFixed(d)} · SL ${s.stop.toFixed(d)} · TP ${s.target.toFixed(d)}`, market: { symbol: mk.symbol, feed: mk.kind, tfMs: tf, key: `EB scan|${c.symbol}|${tf}|${seen.get(c.symbol) ?? ''}`, indicator: { btnId: 'engulfBtn', onClass: 'ebp-on' }, image: marketImage({ kind: mk.kind, symbol: mk.symbol, feedLabel: feedName(mk.kind), tfMs: tf, bars: fpOf.get(c.symbol), hit: c.hit as { dir?: 1 | -1 } }) }
            });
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
    const b = document.getElementById('engulfBtn');
    if (b && !b.classList.contains('ebp-on')) b.click();
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-ebs]')?.dataset.ebs;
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
      else if (act === 'filter') S.filter = engulfScanShowOf(val);
      else if (act === 'auto') S.auto = Number(val);
      else if (act === 'alerts') S.alerts = (t as HTMLInputElement).checked;
      else if (act === 'entriesOnly') S.entriesOnly = (t as HTMLInputElement).checked;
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

  if (!document.getElementById('ebs-style')) {
    const st = document.createElement('style');
    st.id = 'ebs-style';
    st.textContent = `.ebs-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.ebs-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.ebs-bar label{display:flex;gap:4px;align-items:center}
.ebs-win textarea{width:100%;box-sizing:border-box;font:inherit;resize:vertical}
.ebs-go{background:#2ea8ff;color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.ebs-note{color:var(--muted,#a8957d);font-size:11px;line-height:1.35}
.ebs-table{width:100%;border-collapse:collapse}.ebs-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.ebs-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.ebs-table td:last-child{width:1%}.ebs-table button{cursor:pointer;padding:2px 6px}
.ebs-buy{color:#26a69a}.ebs-sell{color:#ef5350}.ebs-open{color:#26a69a;font-weight:600}.ebs-ready{color:#f2b705;font-weight:600}.ebs-muted{color:var(--muted,#a8957d);font-size:11px}`;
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
    key: 'engulf-scan',
    title: 'Engulfing Bar scan',
    strategy: 'Engulfing Bar',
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
    filter: () => ({ label: 'Alert on', choices: [['all', 'every stage'], ['fills', 'fills only']], value: S.entriesOnly ? 'fills' : 'all' }),
    setFilter: (v) => {
      S.entriesOnly = v === 'fills';
      save();
      render();
      scannerChanged();
    },
  });
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'engulf-scan',
        title: '🔎 EB Play scan',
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

  // ── Ribbon: "EB scan" next to the EB Play button (mountEngulfingBar made the group) ──
  const eb = document.getElementById('engulfBtn');
  const btn = document.createElement('button');
  btn.className = 'rbig';
  btn.id = 'engulfScanBtn';
  btn.title = 'Engulfing Bar Play on many assets: fresh engulfing bars with the limit waiting in the 0.25–0.5 band, filled trades, entry / SL / TP and each asset’s record; auto refresh and alerts';
  btn.innerHTML = '<span>🔎</span>EB scan';
  btn.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'engulf-scan' } })));
  if (eb) eb.after(btn);
}
