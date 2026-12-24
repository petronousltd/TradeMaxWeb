/**
 * Session Liquidity + IFVG (src/indicators/sessionIfvg.ts, Pack 23) on the chart and as a scanner
 * (Indicators & Strategies → "Session IFVG on chart" / "Session IFVG scan · settings"):
 *  - Chart, drawn like the video: the "Asia" (lavender) and "London" (pink) session boxes with AS.H / AS.L / LO.H /
 *    LO.L, each level's line running right until it is swept, the grey IFVG box with its dashed midline, and the
 *    position — teal target / pink stop boxes with "Target: … Amount: …", "Stop: …" and the Risk/Reward Ratio — plus a
 *    rules checker (top right) with ✓ / … (what each rule waits for) / ✗ (why) and a performance panel.
 *  - Scanner: today's state on every asset (1m–5m history), with the Show filter by step.
 *  - Settings in the same window (and the Report's ⚙ Inputs).
 * Closed bars only. Nothing is traded.
 *
 * Usage (main.ts): mountSessionIfvg({ app, chart });
 */
import { liveSignals, LiveSignalState, publishRules, RECENT_BARS, signalLine } from '../notify/rules';
import type { OrderflowApp } from '../app';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { hhmm } from '../indicators/orb930';
import { perfStats, PerfStats } from '../indicators/perfStats';
import { runSessionIfvg, SLI_DEFAULTS, SliBar, sliChecklist, SliDay, SliParams } from '../indicators/sessionIfvg';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { panelPos } from './panelDrag';
import { loadShow, saveShow, ShowDefs, showSelectHtml, showsRow, validShow } from './scanShowSets';
import { onSettingsChanged } from './settingsBus';

export const SLI_KEY = 'trademax.sli.v1';
export interface SliUi {
  enabled: boolean;
  /** Sessions drawn on the chart (the latest days). */
  days: number;
  /** Risk amount shown in the position labels. */
  riskCash: number;
  panel: boolean;
  scanTf: number;
  max: number;
  showAll: boolean;
  p: SliParams;
}
export const SLI_UI_DEFAULTS: SliUi = { enabled: false, days: 2, riskCash: 500, panel: true, scanTf: 60_000, max: 80, showAll: false, p: { ...SLI_DEFAULTS } };
export function loadSli(): SliUi {
  try {
    const raw = JSON.parse(localStorage.getItem(SLI_KEY) ?? '{}') as Partial<SliUi>;
    return { ...SLI_UI_DEFAULTS, ...raw, p: { ...SLI_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...SLI_UI_DEFAULTS, p: { ...SLI_DEFAULTS } };
  }
}

const TZ_NAME: Record<string, string> = { UTC: 'UTC', 'America/New_York': 'New York', 'Europe/London': 'London' };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const toBars = (bs: readonly FootprintBar[]): SliBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
const tfName = (ms: number) => (ms >= 3_600_000 ? `${ms / 3_600_000}H` : `${ms / 60_000}m`);

/** Scanner rows: today's step (0–5) and a one-line state. */
export interface SliRow {
  stage: number;
  dir?: 1 | -1;
  label: string;
}
export function sliRow(days: readonly SliDay[], bars: readonly SliBar[], p: SliParams): SliRow {
  const ck = sliChecklist(days, bars, p);
  const live = ck.checks.find((c) => c.mark === '…' || c.mark === '✗');
  return { stage: ck.stage, dir: ck.dir, label: `${ck.head.replace('SESSION LIQUIDITY · ', '')}${live ? ` — ${live.text.replace(/^[①②③④⑤] /, '')}` : ''}` };
}
export const SLI_SCAN_SHOW: ShowDefs<SliRow> = [
  ['sweep', '② Asia liquidity swept (in order) or later', (r) => r.stage >= 2],
  ['fvg', '③ FVG of the sweep leg tracked or later', (r) => r.stage >= 3],
  ['entry', '④ Inverted → entry today (in trade or done)', (r) => r.stage >= 4],
  ['waiting', '① Asia closed · waiting for the sweep', (r) => r.stage === 1],
  ['long', 'Long', (r) => r.stage >= 2 && r.dir === 1],
  ['short', 'Short', (r) => r.stage >= 2 && r.dir === -1],
];

export function mountSessionIfvg(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const sliSig: LiveSignalState = {};
  const sym = () => app.feed?.symbol ?? '';
  const S = loadSli();
  const save = () => {
    try {
      localStorage.setItem(SLI_KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const tzName = () => TZ_NAME[S.p.tz] ?? S.p.tz;

  // ── Chart ──
  let cache: { key: string; days: SliDay[]; bars: SliBar[]; perf: PerfStats } | undefined;
  const latest = () => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 30) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(S.p)}|${closed.length}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toBars(closed);
      const days = runSessionIfvg(bars, S.p);
      const done = days.flatMap((d) => d.setups.flatMap((s) => (s.status === 'done' && s.r !== undefined ? [{ dir: s.dir, r: s.r }] : [])));
      cache = { key, days, bars, perf: perfStats(done) };
      // New signal on the latest closed bars → event list → Telegram / WhatsApp (src/notify/rules.ts).
      liveSignals(sliSig, days.flatMap((d) => d.setups.flatMap((x) => (x.entry !== undefined && x.stop !== undefined && (x.invI ?? -1) >= closed.length - RECENT_BARS ? [{ key: `${closed[x.sweepI]?.start}|${x.dir}`, text: signalLine('Session IFVG', sym(), x.dir, x.entry, x.stop, x.target, `swept ${x.swept}`) }] : []))), !app.replaying && app.status?.state === 'live', (text) => app.pushEvent({ ts: Date.now(), level: 'signal', text }));
    }
    return cache;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const c = latest();
    if (!c) return;
    const tf = app.cfg.timeframeMs || 60_000;
    const top = tr.priceTop ?? 0;
    const N = c.bars.length;
    const X = (i: number) => tr.tsToX(c.bars[Math.max(0, Math.min(i, N - 1))].t);
    const Xend = (i: number) => tr.tsToX(c.bars[Math.max(0, Math.min(i, N - 1))].t + tf);
    const Y = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    const line = (x0: number, x1: number, y: number, col: string, w = 1, dash: number[] = []) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
      g.setLineDash([]);
      g.lineWidth = 1;
    };
    const tag = (txt: string, x: number, y: number, col: string, base: CanvasTextBaseline = 'bottom') => {
      g.textBaseline = base;
      g.fillStyle = col;
      g.fillText(txt, x, y);
    };
    const label = (txt: string, x: number, y: number, bg: string) => {
      g.font = '10px system-ui, sans-serif';
      const w = g.measureText(txt).width + 8;
      g.fillStyle = bg;
      g.fillRect(x, y - 8, w, 16);
      g.fillStyle = '#fff';
      g.textBaseline = 'middle';
      g.fillText(txt, x + 4, y);
    };
    // A level's line runs right until the first bar that trades through it.
    const sweptAt = (from: number, p: number, up: boolean) => {
      for (let i = from + 1; i < N; i++) if (up ? c.bars[i].h > p : c.bars[i].l < p) return i;
      return undefined;
    };
    const box = (s: { i0: number; i1: number; hi: number; lo: number; hiI: number; loI: number }, name: string, short: string, fill: string, ink: string, lineCol: string) => {
      const x0 = X(s.i0);
      const x1 = Xend(s.i1);
      g.fillStyle = fill;
      g.fillRect(x0, Y(s.hi), x1 - x0, Y(s.lo) - Y(s.hi));
      const big = Math.max(14, Math.min(64, Math.abs(Y(s.lo) - Y(s.hi)) * 0.35, (x1 - x0) / (name.length * 0.62)));
      g.font = `${Math.round(big)}px system-ui, sans-serif`;
      tag(name, x0 + 6, (Y(s.hi) + Y(s.lo)) / 2, ink, 'middle');
      g.font = '10px system-ui, sans-serif';
      for (const [p, i, up, nm] of [
        [s.hi, s.hiI, true, `${short}.H`],
        [s.lo, s.loI, false, `${short}.L`],
      ] as const) {
        const sw = sweptAt(s.i1, p, up);
        line(X(i), sw !== undefined ? Xend(sw) : tr.plotRight, Y(p), lineCol, 1, sw !== undefined ? [] : [4, 3]);
        tag(nm, X(i) - 6, Y(p) + (up ? -4 : 4), '#9e9e9e', up ? 'bottom' : 'top');
        if (sw !== undefined) tag('swept', Xend(sw) + 3, Y(p), '#9e9e9e', 'middle');
      }
    };
    for (const d of c.days.slice(-Math.max(1, S.days))) {
      box(d.asia, 'Asia', 'AS', 'rgba(140,158,255,0.13)', 'rgba(140,158,255,0.55)', '#7986cb');
      if (d.london) box(d.london, 'London', 'LO', 'rgba(244,143,177,0.13)', 'rgba(244,143,177,0.6)', '#f48fb1');
      for (const s of d.setups) {
        if (!s.fvg) continue;
        // The IFVG: grey box with its dashed midline.
        const fx0 = X(s.fvg.i1);
        const fx1 = s.invI !== undefined ? Xend(s.invI) + 40 : Xend(Math.min(N - 1, s.fvg.i + 20));
        const ft = Math.max(s.fvg.top, s.fvg.bot);
        const fb = Math.min(s.fvg.top, s.fvg.bot);
        g.fillStyle = 'rgba(158,158,158,0.45)';
        g.fillRect(fx0, Y(ft), fx1 - fx0, Y(fb) - Y(ft));
        line(fx0, fx1, Y((ft + fb) / 2), '#e0e0e0', 1, [4, 3]);
        g.font = '10px system-ui, sans-serif';
        tag(s.invI !== undefined ? 'IFVG' : 'FVG', fx0 + 3, Y(ft) - 2, '#bdbdbd');
        // The position.
        if (!dirFlipped('sli') && s.entry !== undefined && s.stop !== undefined && s.target !== undefined && s.invI !== undefined) {
          const px0 = X(s.invI);
          const px1 = s.exitI !== undefined ? Xend(s.exitI) : Math.max(px0 + 100, tr.plotRight - 8);
          g.fillStyle = 'rgba(77,182,172,0.30)';
          g.fillRect(px0, Math.min(Y(s.entry), Y(s.target)), px1 - px0, Math.abs(Y(s.target) - Y(s.entry)));
          g.fillStyle = 'rgba(244,143,177,0.32)';
          g.fillRect(px0, Math.min(Y(s.entry), Y(s.stop)), px1 - px0, Math.abs(Y(s.stop) - Y(s.entry)));
          const sd = Math.abs(s.entry - s.stop);
          const td = Math.abs(s.target - s.entry);
          const rr = td / Math.max(1e-12, sd);
          const L = s.dir === 1;
          label(`Target: ${fmtP(td)} (${((td / s.entry) * 100).toFixed(2)}%), Amount: ${(S.riskCash * rr).toLocaleString('en-US', { maximumFractionDigits: 2 })} · ${s.targetName}`, px0 + 4, Y(s.target) + (L ? -10 : 10), '#00897b');
          label(`Stop: ${fmtP(sd)} (${((sd / s.entry) * 100).toFixed(2)}%), Amount: ${S.riskCash.toLocaleString('en-US')}`, px0 + 4, Y(s.stop) + (L ? 10 : -10), '#e53935');
          label(`${L ? 'LONG' : 'SHORT'} ${fmtP(s.entry)} · Risk/Reward Ratio: ${rr.toFixed(2)}${s.exitI !== undefined ? ` → ${s.how === 'target' ? 'TP' : s.how === 'stop' ? 'SL' : 'flat'} ${(s.r ?? 0) >= 0 ? '+' : ''}${(s.r ?? 0).toFixed(2)}R` : ''}`, px0 + 4, Y(s.entry) + (L ? 12 : -12), s.how === 'stop' ? '#e53935' : '#00897b');
        }
      }
    }
    g.restore();
    // The rules checker (top right, stacked with the other checklists).
    if (S.panel) {
      const ck = sliChecklist(c.days, c.bars, S.p);
      const head = `${ck.head} · sessions ${tzName()}${tf > 300_000 ? ' · use a 1–5 minute chart' : ''}`;
      const lines = ck.checks.map((x) => `${x.mark} ${x.text}`);
      g.save();
      g.font = 'bold 11px Inter, system-ui, sans-serif';
      const w = Math.min(640, Math.max(g.measureText(head).width, ...lines.map((x) => g.measureText(x).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      publishRules('Session Liquidity IFVG', head, lines); // the rules checker goes with its Telegram / WhatsApp alerts
      const { x, y } = panelPos('sessionIfvgMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, top, h), w, h);
      g.fillStyle = 'rgba(19,23,34,.88)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.textBaseline = 'alphabetic';
      g.fillStyle = '#ffb74d';
      g.fillText(head, x + 8, y + 16);
      g.font = '11px Inter, system-ui, sans-serif';
      ck.checks.forEach((k, j) => {
        g.fillStyle = k.mark === '✓' ? '#d1d4dc' : k.mark === '✗' ? '#ff8a80' : '#8a8f9c';
        g.fillText(lines[j], x + 8, y + 30 + j * 14, w - 14);
      });
      g.restore();
    }
  };

  // ── Scanner + settings window ──
  type Row = { info: SymbolInfo; st?: SliRow; price?: number; err?: string };
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'binance';
  let show = validShow(SLI_SCAN_SHOW, loadShow('sli'));
  const toTime = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
  const fromTime = (v: string, d: number) => {
    const m = /^(\d{1,2}):(\d{2})/.exec(v);
    return m ? Math.min(1439, Number(m[1]) * 60 + Number(m[2])) : d;
  };
  const settingsHtml = () => {
    const p = S.p;
    const sel = (k: string, cur: string | number, opts: Array<[string | number, string]>) => `<select data-sl="${k}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === String(cur) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    const num = (k: string, v: number, min: number, max: number, step: number) => `<input type="number" data-sl="${k}" value="${v}" min="${min}" max="${max}" step="${step}" style="width:62px">`;
    const chk = (k: string, v: boolean, l: string) => `<label><input type="checkbox" data-sl="${k}"${v ? ' checked' : ''}> ${l}</label>`;
    const time = (k: string, v: number) => `<input type="time" data-sl="${k}" value="${toTime(v)}" style="width:86px">`;
    return `<details class="sl-set"><summary>⚙ Settings (sessions, sweep, IFVG, risk, display)</summary><div class="sl-grid">
      <label>Timezone ${sel('tz', p.tz, [['America/New_York', 'New York (the video)'], ['UTC', 'UTC'], ['Europe/London', 'London']])}</label>
      <label>Asia ${time('asiaStart', p.asiaStart)} → ${time('asiaEnd', p.asiaEnd)}</label>
      <label>London ${time('londonStart', p.londonStart)} → ${time('londonEnd', p.londonEnd)}</label>
      <label>Last sweep / entry ${time('lastEntry', p.lastEntry)}</label>
      <label>Flat at ${time('flat', p.flat)}</label>
      ${chk('needOther', p.needOther, 'The other Asia extreme first (the video’s order)')}
      ${chk('wickClose', p.wickClose, 'Sweep candle must close back inside Asia')}
      <label>FVG min size ${num('fvgAtr', p.fvgAtr, 0, 5, 0.05)} × ATR</label>
      <label>FVG formed up to ${num('lookback', p.lookback, 1, 300, 1)} bars before the sweep extreme</label>
      <label>Stop ${sel('stopMode', p.stopMode, [['fvg', 'just beyond the FVG (the video)'], ['candle', 'beyond the inversion candle'], ['sweep', 'beyond the sweep extreme']])}</label>
      <label>Stop buffer ${num('stopBuf', p.stopBuf, 0, 2, 0.01)} × FVG height</label>
      <label>Min reward : risk ${num('minRR', p.minRR, 0, 50, 0.1)}</label>
      <label>Sides ${sel('dirs', p.dirs, [['both', 'long and short'], ['long', 'long only'], ['short', 'short only']])}</label>
      <label>Days on chart ${num('days', S.days, 1, 10, 1)}</label>
      <label>Risk amount shown ${num('riskCash', S.riskCash, 1, 1e7, 1)}</label>
      <label>Scanner timeframe ${sel('scanTf', S.scanTf, [[60_000, '1m'], [120_000, '2m (the video)'], [300_000, '5m']])}</label>
      ${chk('panel', S.panel, 'Rules checker')}
      <button data-sl="reset">Defaults</button></div></details>`;
  };
  const render = () => {
    const sorted = [...rows].sort((a, b) => (b.st?.stage ?? -1) - (a.st?.stage ?? -1));
    const shown = show !== 'all' ? sorted.filter((r) => r.st && showsRow(SLI_SCAN_SHOW, show, r.st)) : S.showAll ? sorted : sorted.filter((r) => r.st && r.st.stage >= 2);
    for (const b of bodies)
      b.innerHTML = `<div class="sl-w"><div class="sl-bar"><b>${esc(kind || kindNow())}</b>
        <select data-sl="max">${[30, 80, 150, 400].map((n) => `<option value="${n}"${n === S.max ? ' selected' : ''}>${n === 400 ? 'All' : `Top ${n}`}</option>`).join('')}</select>
        ${running ? '<button data-sl="stop">■ Stop</button>' : '<button data-sl="scan" class="sl-go">Scan</button>'}
        ${showSelectHtml('sl', SLI_SCAN_SHOW, show)}
        <label><input type="checkbox" data-sl="all"${S.showAll ? ' checked' : ''}> All</label>
        <button data-sl="chart" class="${S.enabled ? 'sl-on' : ''}">${S.enabled ? '✓ On chart' : 'Show on chart'}</button></div>
        <div class="sl-m">${esc(progress)} · ${tfName(S.scanTf)} bars · Asia ${hhmm(S.p.asiaStart)}–${hhmm(S.p.asiaEnd)} · London ${hhmm(S.p.londonStart)}–${hhmm(S.p.londonEnd)} (${esc(tzName())}) · sweep → FVG → inversion → London high / low</div>
        ${settingsHtml()}${perfPanelSettingsHtml('sli')}
        <table class="sl-t"><tr><th>Asset</th><th>Price</th><th>Step</th><th>Session Liquidity + IFVG</th><th></th></tr>${
          shown.length
            ? shown.map((r) => `<tr><td><b>${esc(r.info.symbol)}</b></td><td>${fmtP(r.price)}</td><td>${r.st ? `${r.st.stage}/5` : ''}</td><td>${r.err ? `<span class="sl-m">${esc(r.err)}</span>` : r.st ? `<span class="${r.st.dir === -1 ? 'sl-s' : r.st.dir === 1 ? 'sl-b' : 'sl-m'}">${esc(r.st.label)}</span>` : '…'}</td><td><button data-sl="view" data-sym="${esc(r.info.symbol)}">📈</button></td></tr>`).join('')
            : `<tr><td colspan="5" class="sl-m">${!rows.length ? 'Press Scan.' : show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'No Asia liquidity swept today (tick All to see every asset).'}</td></tr>`
        }</table></div>`;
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
      rows = (await fetchSymbols(kind)).symbols.slice(0, S.max).map((info) => ({ info }));
      let next = 0;
      let done = 0;
      const grid = new PriceGrid(1);
      const worker = async () => {
        while (!ac.signal.aborted && next < rows.length) {
          const r = rows[next++];
          try {
            const feed = createFeed(kind, r.info.symbol);
            if (!feed) throw new Error('not available');
            const fp = await fetchHistoryBars(feed, S.scanTf, grid, 1500, ac.signal);
            const bars = toBars(fp.slice(0, -1));
            r.st = sliRow(runSessionIfvg(bars, S.p), bars, S.p);
            r.price = fp[fp.length - 1]?.close;
          } catch (e) {
            if (ac.signal.aborted) return;
            r.err = String((e as Error)?.message ?? e).slice(0, 60);
          }
          progress = `${++done}/${rows.length}`;
          render();
          await new Promise((res) => setTimeout(res, 120));
        }
      };
      await Promise.all([worker(), worker(), worker()]);
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets`;
    } catch (e) {
      progress = `Failed: ${String((e as Error)?.message ?? e).slice(0, 60)}`;
    }
    if (running === ac) running = undefined;
    render();
  };
  const view = (sym: string) => {
    if (!S.enabled) setEnabled(true);
    const fs = document.getElementById('feed') as HTMLSelectElement | null;
    if (fs && fs.value !== kind) {
      fs.value = kind;
      fs.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const tfSel = document.getElementById('tf') as HTMLSelectElement | null;
    if (tfSel) tfSel.value = String(S.scanTf);
    const el = document.getElementById('symbol') as HTMLInputElement | null;
    if (!el) return;
    el.value = sym;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    if (app.feed) document.getElementById('stop')?.click();
    document.getElementById('start')?.click();
  };
  const onWin = (e: Event) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>('[data-sl]')?.dataset.sl;
    if (!act) return;
    if (e.type === 'change') {
      const v = (t as HTMLInputElement).value;
      const ck = (t as HTMLInputElement).checked;
      const p = S.p as unknown as Record<string, unknown>;
      const nv = Number(v);
      if (act === 'max') S.max = nv;
      else if (act === 'all') S.showAll = ck;
      else if (act === 'show') {
        show = validShow(SLI_SCAN_SHOW, v);
        saveShow('sli', show);
        render();
        return;
      } else if (act === 'days') S.days = Math.max(1, Math.min(10, Math.round(nv) || 2));
      else if (act === 'riskCash') S.riskCash = Math.max(1, nv || 500);
      else if (act === 'scanTf') S.scanTf = nv || 60_000;
      else if (act === 'panel') S.panel = ck;
      else if (['asiaStart', 'asiaEnd', 'londonStart', 'londonEnd', 'lastEntry', 'flat'].includes(act)) p[act] = fromTime(v, p[act] as number);
      else if (act === 'tz' || act === 'stopMode' || act === 'dirs') p[act] = v;
      else if (act === 'needOther' || act === 'wickClose') p[act] = ck;
      else if (['fvgAtr', 'lookback', 'stopBuf', 'minRR'].includes(act)) {
        if (Number.isFinite(nv) && nv >= 0) p[act] = act === 'lookback' ? Math.max(1, Math.round(nv)) : nv;
      } else return;
      if (!['max', 'all', 'days', 'riskCash', 'panel'].includes(act)) rows = [];
      save();
      cache = undefined;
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
    else if (act === 'chart') {
      setEnabled(!S.enabled);
      render();
    } else if (act === 'reset') {
      S.p = { ...SLI_DEFAULTS };
      Object.assign(S, { days: SLI_UI_DEFAULTS.days, riskCash: SLI_UI_DEFAULTS.riskCash, panel: true, scanTf: SLI_UI_DEFAULTS.scanTf });
      rows = [];
      cache = undefined;
      save();
      app.dirty = true;
      render();
    }
  };
  // The Report tab's ⚙ Inputs rewrote the settings: reload them, drop stale results, redraw.
  onSettingsChanged(SLI_KEY, () => {
    Object.assign(S, loadSli());
    cache = undefined;
    rows = [];
    app.dirty = true;
    render();
  });
  if (!document.getElementById('sl-style')) {
    const st = document.createElement('style');
    st.id = 'sl-style';
    st.textContent = `.sl-w{display:flex;flex-direction:column;gap:6px;font-size:12px}.sl-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.sl-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.sl-m{color:var(--muted,#a8957d);font-size:11px}.sl-b{color:#26a69a}.sl-s{color:#ef5350}.sl-t{width:100%;border-collapse:collapse}
.sl-t th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.sl-t td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.sl-on{outline:1px solid var(--accent,#f2b705)}
.sl-set summary{cursor:pointer;color:var(--accent,#f2b705)}.sl-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:4px 12px;margin-top:6px}
.sl-grid label{display:flex;gap:6px;align-items:center;font-size:11px}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'sli-scan',
        title: '🌏 Session Liquidity + IFVG · scanner & settings',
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

  // Ribbon: Indicators & Strategies → Session IFVG.
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    onBtn?.classList.toggle('sl-on', on);
    if (onBtn) onBtn.title = `Session Liquidity + IFVG on chart: ${on ? 'ON' : 'off'} — Asia / London highs and lows, the sweep, the inversion FVG entry, the London high / low target`;
    save();
    app.dirty = true;
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="sliChartBtn"><span>🌏</span>Session IFVG on chart</button><button class="rbig" id="sliScanBtn" title="Session Liquidity + IFVG on every asset of the market and its settings"><span>🔎</span>Session IFVG scan · settings</button></div>' +
      '<div class="rcap">Session Liquidity IFVG</div>'; // no ':' — ribbon dropdown titles are split on it
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#sliChartBtn');
    // Right-click = this strategy's settings window (the settings are saved and shared with the chart and its scanners).
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'sli-scan' } }));
    });
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    group.querySelector('#sliScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'sli-scan' } })));
  }
  setEnabled(S.enabled);
  registerPerfPanel('sli', { label: 'Session Liquidity + IFVG', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    const c = S.enabled && !tr.priceBased ? latest() : undefined;
    if (!c) return;
    const setups = c.days.reduce((a, d) => a + d.setups.length, 0);
    drawPerfPanel(g, tr, 'sli', 'SESSION LIQUIDITY + IFVG', c.perf, { dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.days.flatMap((d) => d.setups.map((x) => dirTrade(x.dir, x.invI, x.entry, x.stop, x.target, x.exitI, x.how === 'time'))) }, visible: () => S.enabled, extra: [['DAYS', String(c.days.length)], ['SWEEPS', String(setups)], ['SESSIONS', tzName()]] });
  };
  registerChartLayer('sli', { label: 'Session Liquidity + IFVG', isOn: () => S.enabled, off: () => setEnabled(false) });
}
