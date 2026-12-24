/**
 * DRT (Dealing Range Theory, Ali Khan) on the chart and as a scanner (Indicators & Strategies → DRT):
 *
 *  - Chart layer ("DRT on chart"): the newest dealing range of the chart's own bars (src/indicators/drt.ts, closed bars
 *    only) — a box from the leg's origin with DRH / 75DRT / 50DRT / 25DRT / DRL, the raid (or FVG rebalance / sweep)
 *    marker, and the entry, stop and target with the setup's state (SETUP waiting, IN TRADE, or the last result).
 *  - Scanner ("DRT scan"): the same engine on every asset of the chart's market at the chosen timeframe — rows IN TRADE,
 *    SETUP (range confirmed, waiting for the entry) and RECENT, with entry, stop, target, R:R and the study's tested
 *    result for that timeframe. 📈 opens the chart (and turns the chart layer on).
 * One settings set is shared: profile (reversal / continuation), entry level, HTF bias. Nothing is traded.
 *
 * Usage (main.ts): mountDrt({ app, chart });
 */
import { liveSignals, LiveSignalState, RECENT_BARS, signalLine } from '../notify/rules';
import type { OrderflowApp } from '../app';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import {
  DEFAULT_DRT, DEFAULT_DRT_CONT, DRT_CONT_LESSON, DRT_LESSON, DrtBar, DrtRange, DrtStatus, DrtTrade, drtStatus, runDrt, runDrtContinuation,
} from '../indicators/drt';
import { drtTested } from '../setups/detectors/struct/smc';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { perfStats, PerfStats } from '../indicators/perfStats';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { drawDrtOnHiLo, drtAnchorOn } from './drtAnchor';
import { TIMEFRAMES } from '../core/timeframes';
import { onSettingsChanged } from './settingsBus';
import { drtScanShows, loadShow, saveShow, showSelectHtml, showsRow, validShow } from './scanShowSets';

const KEY = 'trademax.drt.v1';
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)

export interface DrtSettings {
  enabled: boolean;
  profile: 'reversal' | 'continuation';
  model: '25' | '50' | 'cid';
  contLevel: '25' | '50' | '75';
  htf: number;
  tf: number;
  max: number;
  showAll: boolean;
}
/** Defaults = the versions that tested best (4h): continuation 75DRT; reversal Entry 1 (25DRT) with equal highs. */
export const DRT_UI_DEFAULTS: DrtSettings = { enabled: false, profile: 'continuation', model: '25', contLevel: '75', htf: 0, tf: 14_400_000, max: 80, showAll: false };

const toDrt = (bs: readonly FootprintBar[]): DrtBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));

/** Engine run for the settings (pure; used by the chart layer, the scanner and the tests). */
export function drtRun(bars: readonly DrtBar[], s: Pick<DrtSettings, 'profile' | 'model' | 'contLevel' | 'htf'>): { ranges: DrtRange[]; trades: DrtTrade[]; expiry: number } {
  if (s.profile === 'continuation') {
    const c = { ...DEFAULT_DRT_CONT, level: s.contLevel, htf: s.htf };
    return { ...runDrtContinuation(bars, c), expiry: c.expiry };
  }
  const p = { ...DEFAULT_DRT, model: s.model, htf: s.htf };
  return { ...runDrt(bars, p), expiry: p.expiry };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(1) : Math.abs(v) >= 10 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const rrOf = (r: DrtRange) => (Number.isFinite(r.entry) && r.entry !== r.stop ? Math.abs(r.target - r.entry) / Math.abs(r.entry - r.stop) : NaN);
const label = (s: Pick<DrtSettings, 'profile' | 'model' | 'contLevel'>) => (s.profile === 'continuation' ? DRT_CONT_LESSON[s.contLevel] : DRT_LESSON[s.model]);
const RANK: Record<DrtStatus['kind'], number> = { trade: 0, setup: 1, recent: 2, none: 3 };

export function mountDrt(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const drtSig: LiveSignalState = {};
  const sym = () => app.feed?.symbol ?? '';
  const S: DrtSettings = (() => {
    try {
      return { ...DRT_UI_DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DrtSettings>) };
    } catch {
      return { ...DRT_UI_DEFAULTS };
    }
  })();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Chart layer ──
  let cache: { key: string; st: DrtStatus; bars: DrtBar[]; perf: PerfStats; trades: ReturnType<typeof drtRun>['trades'] } | undefined;
  const chartStatus = (): { st: DrtStatus; bars: DrtBar[] } | undefined => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(0, -1); // the forming bar is left out: nothing repaints
    if (closed.length < 60) return undefined;
    const last = closed[closed.length - 1];
    const key = `${S.profile}|${S.model}|${S.contLevel}|${S.htf}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toDrt(closed);
      const res = drtRun(bars, S);
      let st = drtStatus(res, bars.length, res.expiry, 30);
      // Nothing live: still show the newest confirmed range (dimmed) so the levels are visible.
      if (st.kind === 'none' && res.ranges.length) st = { kind: 'none', range: res.ranges[res.ranges.length - 1] };
      cache = { key, st, bars, trades: res.trades, perf: perfStats(res.trades.filter((t) => t.how !== 'open').map((t) => ({ dir: t.dir, r: t.r }))) };
      // New signal on the latest closed bars → event list → Telegram / WhatsApp (src/notify/rules.ts).
      liveSignals(drtSig, res.trades.filter((x) => x.i >= closed.length - RECENT_BARS).map((x) => ({ key: `${closed[x.i]?.start}|${x.dir}`, text: signalLine('DRT', sym(), x.dir, x.entry, x.stop, x.target) })), !app.replaying && app.status?.state === 'live', (text) => app.pushEvent({ ts: Date.now(), level: 'signal', text }));
    }
    return { st: cache.st, bars: cache.bars };
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    // 📍 On chart H / L: the DRT fib plan on the chart's H / L labels instead of this tool's own swing range.
    if (drtAnchorOn() && drawDrtOnHiLo(g, tr, app, { kind: 'drtfib', model: S.profile })) return;
    const cs = chartStatus();
    const r = cs?.st.range;
    if (!cs || !r || !Number.isFinite(r.lo) || !Number.isFinite(r.hi)) return;
    const { st, bars } = cs;
    const tf = app.cfg.timeframeMs || (bars.length > 1 ? bars[1].t - bars[0].t : 60_000);
    const top = tr.priceTop ?? 0;
    const dim = st.kind === 'none' || st.kind === 'recent';
    const o = Math.max(0, Math.min(bars.length - 1, r.originI ?? r.sweepI));
    const x0 = Math.max(0, tr.tsToX(bars[o].t));
    const endI = st.trade && st.trade.how !== 'open' ? st.trade.exitI : undefined;
    const x1 = endI !== undefined && bars[endI] ? Math.min(tr.plotRight, tr.tsToX(bars[endI].t + tf)) : tr.plotRight;
    if (x1 <= 0 || x0 >= tr.plotRight) return;
    const yOf = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    g.globalAlpha = dim ? 0.45 : 1;
    // Box (premium half above the 50, discount half below).
    const yH = yOf(r.hi);
    const yM = yOf((r.hi + r.lo) / 2);
    const yL = yOf(r.lo);
    g.fillStyle = 'rgba(239,83,80,0.06)';
    g.fillRect(x0, yH, x1 - x0, yM - yH);
    g.fillStyle = 'rgba(38,166,154,0.06)';
    g.fillRect(x0, yM, x1 - x0, yL - yM);
    g.font = '10px system-ui, sans-serif';
    g.textBaseline = 'middle';
    g.textAlign = 'right';
    const lvl = (f: number, color: string, name: string, w: number, dash: number[] = []) => {
      const p = r.lo + f * (r.hi - r.lo);
      const y = yOf(p);
      g.strokeStyle = color;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
      g.setLineDash([]);
      g.fillStyle = color;
      g.fillText(`${name} ${fmtP(p)}`, x1 - 4, y - 7);
    };
    lvl(1, '#4f8cff', 'DRH', 1.5);
    lvl(0.75, '#ff9f43', '75DRT', 1, [5, 4]);
    lvl(0.5, '#ff4d4d', '50DRT', 1, [5, 4]);
    lvl(0.25, '#ff9f43', '25DRT', 1, [5, 4]);
    lvl(0, '#4f8cff', 'DRL', 1.5);
    // Raid / rebalance / sweep marker.
    if (Number.isFinite(r.raided) && bars[r.sweepI]) {
      const x = tr.tsToX(bars[r.sweepI].t + tf / 2);
      const y = yOf(r.raided);
      g.strokeStyle = '#f2b705';
      g.lineWidth = 2;
      g.beginPath();
      g.arc(x, y, 7, 0, Math.PI * 2);
      g.stroke();
      g.textAlign = 'left';
      g.fillStyle = '#f2b705';
      g.fillText(r.profile === 'continuation' ? 'sweep' : r.trigger === 'rebalance' ? 'FVG rebalance' : 'raid', x + 10, y + (r.dir === 1 ? 10 : -10));
    }
    // Entry / stop / target from the confirmation (or fill) onward.
    if (Number.isFinite(r.entry) && !dirFlipped('drt')) {
      const xs = bars[r.defI] ? Math.max(x0, tr.tsToX(bars[r.defI].t)) : x0;
      const seg = (p: number, color: string, text: string, w: number, dash: number[] = []) => {
        const y = yOf(p);
        g.strokeStyle = color;
        g.lineWidth = w;
        g.setLineDash(dash);
        g.beginPath();
        g.moveTo(xs, y);
        g.lineTo(x1, y);
        g.stroke();
        g.setLineDash([]);
        g.textAlign = 'left';
        g.fillStyle = color;
        g.fillText(text, xs + 4, y + 8);
      };
      const entry = st.trade?.entry ?? r.entry;
      seg(r.stop, '#ef5350', `SL ${fmtP(r.stop)}`, 1, [2, 3]);
      seg(r.target, '#26a69a', `TP ${fmtP(r.target)}`, 1, [2, 3]);
      seg(entry, r.dir === 1 ? '#26a69a' : '#ef5350', `ENTRY ${fmtP(entry)}`, 2);
    }
    // State chip at the box's top-left.
    const side = r.dir === 1 ? 'LONG' : 'SHORT';
    const what = st.kind === 'trade' ? `IN TRADE ${side}` : st.kind === 'setup' ? `SETUP ${side} — waiting for the entry` : st.kind === 'recent' ? `${side} ${st.trade?.how === 'target' ? 'hit TP' : st.trade?.how === 'stop' ? 'hit SL' : 'closed'} ${st.barsAgo} bars ago` : 'last range';
    const chip = `DRT ${r.profile === 'continuation' ? 'continuation' : 'reversal'} · ${what}`;
    g.globalAlpha = 1;
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'left';
    const w = g.measureText(chip).width + 10;
    // Under the DRL when there is room (the pane's top-left belongs to the chart legend), else above the DRH.
    const below = yL + 6 + 16 <= tr.priceBottom - 2;
    const cy = below ? yL + 6 : Math.max(top + 24, yH - 22);
    const cx = Math.max(x0 + 2, 8);
    g.fillStyle = 'rgba(14,10,9,0.85)';
    g.fillRect(cx, cy, w, 16);
    g.fillStyle = st.kind === 'none' ? '#a8957d' : r.dir === 1 ? '#26a69a' : '#ef5350';
    g.fillText(chip, cx + 5, cy + 8);
    g.restore();
  };

  // ── Scanner ──
  interface Row {
    info: SymbolInfo;
    st?: DrtStatus;
    price?: number;
    err?: string;
  }
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'deriv';
  const tfLabel = (ms: number) => TFS.find(([v]) => v === ms)?.[1] ?? `${ms / 60_000}m`;
  // "Show" display filter (rules passed so far; remembered; unknown for the profile → Every asset).
  let show = loadShow('drt');

  const cell = (r: Row): string => {
    if (r.err) return `<span class="drt-muted">${esc(r.err)}</span>`;
    const s = r.st;
    if (!s) return '<span class="drt-muted">…</span>';
    if (s.kind === 'none' || !s.range) return '<span class="drt-muted">—</span>';
    const g = s.range;
    const side = g.dir === 1 ? 'BUY' : 'SELL';
    const cls = g.dir === 1 ? 'drt-buy' : 'drt-sell';
    const rr = rrOf(g);
    const lv = `entry ${fmtP(s.trade?.entry ?? g.entry)} · SL ${fmtP(g.stop)} · TP ${fmtP(g.target)}${Number.isFinite(rr) ? ` · ${rr.toFixed(1)}R` : ''}`;
    const how = g.profile === 'continuation' ? 'sweep + break, retrace' : g.trigger === 'rebalance' ? 'FVG rebalance, close through 25DRT' : 'raid, close through 25DRT';
    if (s.kind === 'trade') return `<b class="${cls}">${side} in trade</b> · ${s.barsAgo} bars<div>${lv}</div><div class="drt-muted">${how}</div>`;
    if (s.kind === 'setup') return `<b class="drt-setup">${side} setup</b> · ${s.barsAgo} bars ago<div>${lv}</div><div class="drt-muted">${how}</div>`;
    const res = s.trade?.how === 'target' ? '<span class="drt-buy">TP hit</span>' : s.trade?.how === 'stop' ? '<span class="drt-sell">SL hit</span>' : 'closed';
    return `${side} · ${s.barsAgo} bars ago · ${res} (${(s.trade?.r ?? 0).toFixed(2)}R)`;
  };

  const render = () => {
    const sorted = [...rows].sort((a, b) => RANK[a.st?.kind ?? 'none'] - RANK[b.st?.kind ?? 'none'] || (a.st?.barsAgo ?? 1e9) - (b.st?.barsAgo ?? 1e9));
    const shows = drtScanShows(S.profile);
    show = validShow(shows, show);
    const shown = show !== 'all' ? sorted.filter((r) => r.st && showsRow(shows, show, r.st)) : S.showAll ? sorted : sorted.filter((r) => r.st && r.st.kind !== 'none');
    const counts = { trade: 0, setup: 0, recent: 0 };
    for (const r of rows) if (r.st && r.st.kind !== 'none') counts[r.st.kind]++;
    const tested = drtTested(S.tf, label(S));
    for (const body of bodies) {
      body.innerHTML = `<div class="drt-win">
        <div class="drt-bar">
          <b>${esc(kind || kindNow())}</b>
          <select data-drt="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
          <select data-drt="profile"><option value="continuation"${S.profile === 'continuation' ? ' selected' : ''}>Continuation (Type 1)</option><option value="reversal"${S.profile === 'reversal' ? ' selected' : ''}>Reversal (Type 2)</option></select>
          ${S.profile === 'continuation'
            ? `<select data-drt="contLevel">${(['75', '50', '25'] as const).map((l) => `<option value="${l}"${l === S.contLevel ? ' selected' : ''}>${l}DRT entry</option>`).join('')}</select>`
            : `<select data-drt="model">${([['25', 'Entry 1 · 25DRT'], ['50', 'Entry 2 · 50DRT'], ['cid', 'CID close']] as const).map(([v, l]) => `<option value="${v}"${v === S.model ? ' selected' : ''}>${l}</option>`).join('')}</select>`}
          <select data-drt="htf">${[0, 4, 6].map((h) => `<option value="${h}"${h === S.htf ? ' selected' : ''}>${h ? `HTF bias ×${h}` : 'No HTF bias'}</option>`).join('')}</select>
          <select data-drt="max">${[30, 80, 150, 400].map((n) => `<option value="${n}"${n === S.max ? ' selected' : ''}>${n === 400 ? 'All' : `Top ${n}`}</option>`).join('')}</select>
          ${running ? '<button data-drt="stop">■ Stop</button>' : '<button data-drt="scan" class="drt-go">Scan</button>'}
          ${showSelectHtml('drt', shows, show)}
          <label class="drt-chk"><input type="checkbox" data-drt="all"${S.showAll ? ' checked' : ''}> All</label>
        </div>
        <div class="drt-sum">${esc(progress)}${rows.length && !running ? ` · ${counts.trade} in trade · ${counts.setup} setups · ${counts.recent} recent` : ''}</div>
        ${perfPanelSettingsHtml('drt')}
        <div class="drt-note">${esc(tested)}${S.tf !== 14_400_000 ? ' · Best tested timeframe: 4h.' : ''}</div>
        <table class="drt-table"><thead><tr><th>Asset</th><th>Price</th><th>DRT ${esc(tfLabel(S.tf))}</th><th></th></tr></thead><tbody>
        ${
          shown.length
            ? shown
                .map((r) => `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="drt-muted">${esc(r.info.name)}</div>` : ''}</td><td>${fmtP(r.price)}</td><td>${cell(r)}</td><td><button data-drt="view" data-sym="${esc(r.info.symbol)}" title="Open the chart with DRT drawn">📈</button></td></tr>`)
                .join('')
            : `<tr><td colspan="4" class="drt-muted">${rows.length ? (show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'No DRT setups.') : 'Press Scan.'}</td></tr>`
        }
        </tbody></table>
      </div>`;
    }
  };

  const scan = async () => {
    running?.abort();
    const ac = new AbortController();
    running = ac;
    kind = kindNow();
    rows = [];
    progress = 'Loading…';
    render();
    try {
      const list = await fetchSymbols(kind);
      rows = list.symbols.slice(0, S.max).map((info) => ({ info }));
      let done = 0;
      let next = 0;
      const grid = new PriceGrid(1);
      const settings = { ...S };
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const r = rows[next++];
          try {
            const feed = createFeed(kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchHistoryBars(feed, settings.tf, grid, 700, ac.signal);
            const closed = fp.slice(0, -1);
            if (closed.length < 120) throw new Error('not enough history');
            const bars = toDrt(closed);
            const res = drtRun(bars, settings);
            r.st = drtStatus(res, bars.length, res.expiry, 10);
            r.price = fp[fp.length - 1]?.close;
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          done++;
          progress = `${done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120)); // gentle on public rate limits
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets · ${label(settings)}${settings.htf ? ` · HTF ×${settings.htf}` : ''}`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };

  const view = (symbol: string) => {
    if (!S.enabled) setEnabled(true);
    const fs = document.getElementById('feed') as HTMLSelectElement | null;
    if (fs && fs.value !== kind) {
      fs.value = kind;
      fs.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const tf = document.getElementById('tf') as HTMLSelectElement | null;
    if (tf) {
      if (!Array.from(tf.options).some((o) => Number(o.value) === S.tf)) {
        const o = document.createElement('option');
        o.value = String(S.tf);
        o.textContent = tfLabel(S.tf);
        tf.appendChild(o);
      }
      tf.value = String(S.tf);
    }
    const s = document.getElementById('symbol') as HTMLInputElement | null;
    if (!s) return;
    s.value = symbol;
    s.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };

  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-drt]')?.dataset.drt;
    if (e.type === 'change') {
      const v = (t as HTMLSelectElement).value;
      if (act === 'tf') S.tf = Number(v);
      else if (act === 'max') S.max = Number(v);
      else if (act === 'htf') S.htf = Number(v);
      else if (act === 'profile') S.profile = v === 'reversal' ? 'reversal' : 'continuation';
      else if (act === 'contLevel') S.contLevel = v === '50' ? '50' : v === '25' ? '25' : '75';
      else if (act === 'model') S.model = v === '50' ? '50' : v === 'cid' ? 'cid' : '25';
      else if (act === 'all') S.showAll = (t as HTMLInputElement).checked;
      else if (act === 'show') {
        show = validShow(drtScanShows(S.profile), v);
        saveShow('drt', show);
        render();
        return;
      } else return;
      // Settings that change the setups invalidate the old results.
      if (act !== 'max' && act !== 'all' && act !== 'tf') rows = [];
      save();
      app.dirty = true;
      render();
      return;
    }
    if (act === 'scan') void scan();
    else if (act === 'stop') {
      running?.abort();
      running = undefined;
      render();
    } else if (act === 'view') view(t.closest<HTMLElement>('[data-sym]')!.dataset.sym!);
  };
  // The Report tab's ⚙ Inputs rewrote the settings: reload them (no save back), drop stale results, redraw.
  onSettingsChanged(KEY, () => {
    try {
      Object.assign(S, DRT_UI_DEFAULTS, JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DrtSettings>);
    } catch {
      /* keep the current settings */
    }
    cache = undefined;
    rows = [];
    app.dirty = true;
    render();
  });

  if (!document.getElementById('drt-style')) {
    const st = document.createElement('style');
    st.id = 'drt-style';
    st.textContent = `
.drt-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.drt-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.drt-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.drt-chk{display:flex;gap:4px;align-items:center}
.drt-sum,.drt-note{color:var(--muted,#a8957d)}
.drt-note{font-size:11px}
.drt-table{width:100%;border-collapse:collapse}
.drt-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.drt-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}
.drt-table td:last-child{width:1%}
.drt-table button{cursor:pointer;padding:2px 6px}
.drt-buy{color:#26a69a}.drt-sell{color:#ef5350}.drt-setup{color:#54aaee}.drt-muted{color:var(--muted,#a8957d);font-size:11px}
.drt-on{outline:1px solid var(--accent,#f2b705)}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'drt-scan',
        title: '📐 DRT scan',
        build: (body: HTMLElement) => {
          bodies.add(body);
          render();
          body.addEventListener('click', onWin);
          body.addEventListener('change', onWin);
          return () => {
            bodies.delete(body);
            body.removeEventListener('click', onWin);
            body.removeEventListener('change', onWin);
          };
        },
      },
    }),
  );

  // Follow the chart's market while idle.
  let shownKind = kindNow();
  setInterval(() => {
    const k = kindNow();
    if (!running && k !== shownKind) {
      shownKind = k;
      if (k !== kind) {
        kind = '';
        rows = [];
        progress = '';
      }
      render();
    }
  }, 1000);

  // Ribbon: Indicators & Strategies → DRT (chart toggle + scanner).
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    onBtn?.classList.toggle('drt-on', on);
    if (onBtn) onBtn.title = `DRT on chart: ${on ? 'ON' : 'off'} — dealing range, 25/50/75DRT, raid marker, entry / SL / TP (settings shared with DRT scan)`;
    save();
    app.dirty = true;
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      `<div class="rrow"><button class="rbig" id="drtChartBtn"><span>📐</span>DRT on chart</button><button class="rbig" id="drtScanBtn" title="DRT setups on every asset of the market"><span>🔎</span>DRT scan</button></div>` +
      `<div class="rcap">DRT</div>`;
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#drtChartBtn');
    // Right-click = this strategy's settings window (the settings are saved and shared with the chart and its scanners).
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'drt-scan' } }));
    });
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    group.querySelector('#drtScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'drt-scan' } })));
  }
  setEnabled(S.enabled);
  // Performance panel over every DRT trade on this chart (shared; × hides it, the title folds it).
  registerPerfPanel('drt', { label: 'DRT', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    if (!S.enabled || tr.priceBased || !chartStatus() || !cache) return;
    drawPerfPanel(g, tr, 'drt', `DRT ${S.profile === 'continuation' ? 'CONT' : 'REV'}`, cache.perf, { dir: { bars: app.fp?.bars, t: cache.bars, trades: () => (cache?.trades ?? []).map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.how === 'open' ? undefined : x.exitI, x.how === 'time')) }, visible: () => S.enabled });
  };
  registerChartLayer('drt', { label: 'DRT', isOn: () => S.enabled, off: () => setEnabled(false) });
}
