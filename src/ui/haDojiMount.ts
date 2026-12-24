/**
 * 1m Heikin-Ashi Doji Scalper (src/indicators/haDoji.ts, Pack 24) on the chart and as a scanner
 * (Indicators & Strategies → "HA Doji on chart" / "HA Doji scan · settings"):
 *  - Chart: the 100 EMA (white, as in the video), the clean pullback candles numbered 1, 2, …, the high-volume doji
 *    outlined with its size, and the position — red stop box / green target box with "Stop / Target / RR" — plus the
 *    six-step rules checker (top right) with ✓ / … (what each step waits for) / ✗ (why) and a performance panel.
 *    Step 1 is a button: "Switch the chart to Heikin-Ashi".
 *  - Scanner: every asset's state (1-minute history) with the Show filter by step.
 *  - Settings in the same window (and the Report's ⚙ Inputs).
 * Signals use Heikin-Ashi values; fills / stops / targets are scored on real prices. Nothing is traded.
 *
 * Usage (main.ts): mountHaDoji({ app, chart });
 */
import { liveSignals, LiveSignalState, publishRules, RECENT_BARS, signalLine } from '../notify/rules';
import { panelPos } from './panelDrag';
import type { OrderflowApp } from '../app';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { HD_DEFAULTS, HdBar, hdChecklist, HdParams, HdResult, runHaDoji } from '../indicators/haDoji';
import { perfStats, PerfStats } from '../indicators/perfStats';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { loadShow, saveShow, ShowDefs, showSelectHtml, showsRow, validShow } from './scanShowSets';
import { onSettingsChanged } from './settingsBus';

export const HD_KEY = 'trademax.hadoji.v1';
export interface HdUi {
  enabled: boolean;
  /** Trades drawn on the chart (the latest ones). */
  setups: number;
  panel: boolean;
  scanTf: number;
  max: number;
  showAll: boolean;
  p: HdParams;
}
export const HD_UI_DEFAULTS: HdUi = { enabled: false, setups: 6, panel: true, scanTf: 60_000, max: 80, showAll: false, p: { ...HD_DEFAULTS } };
export function loadHd(): HdUi {
  try {
    const raw = JSON.parse(localStorage.getItem(HD_KEY) ?? '{}') as Partial<HdUi>;
    return { ...HD_UI_DEFAULTS, ...raw, p: { ...HD_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...HD_UI_DEFAULTS, p: { ...HD_DEFAULTS } };
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const toBars = (bs: readonly FootprintBar[]): HdBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));

export interface HdRow {
  stage: number;
  dir?: 1 | -1;
  label: string;
  recent?: boolean;
}
export function hdRow(r: HdResult, bars: readonly HdBar[], p: HdParams): HdRow {
  const ck = hdChecklist(r, bars, p);
  const live = ck.checks.find((c) => c.mark === '…' || c.mark === '✗');
  const last = r.trades[r.trades.length - 1];
  return { stage: ck.stage, dir: ck.dir, recent: !!last && bars.length - 1 - last.i <= 15, label: `${ck.head.replace('HA DOJI SCALPER · ', '')}${live ? ` — ${live.text.replace(/^[①②③④⑤⑥] /, '')}` : ''}` };
}
export const HD_SCAN_SHOW: ShowDefs<HdRow> = [
  ['pull', '③ Clean pullback in place · waiting for the doji', (r) => r.stage === 3],
  ['trade', '④–⑥ In trade (doji entry taken)', (r) => r.stage === 5],
  ['recent', 'Signal in the last 15 candles', (r) => !!r.recent],
  ['long', 'Above the EMA (buys)', (r) => r.dir === 1],
  ['short', 'Below the EMA (sells)', (r) => r.dir === -1],
];

export function mountHaDoji(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const hdSig: LiveSignalState = {};
  const sym = () => app.feed?.symbol ?? '';
  const S = loadHd();
  const save = () => {
    try {
      localStorage.setItem(HD_KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };
  const useHa = () => {
    const sel = document.getElementById('ceType') as HTMLSelectElement | null;
    if (sel && sel.value !== 'heikinAshi') {
      sel.value = 'heikinAshi';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  };
  const haOn = () => (document.getElementById('ceType') as HTMLSelectElement | null)?.value === 'heikinAshi';

  // ── Chart ──
  let cache: { key: string; res: HdResult; bars: HdBar[]; perf: PerfStats } | undefined;
  const latest = () => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 10) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(S.p)}|${closed.length}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toBars(closed);
      const res = runHaDoji(bars, S.p);
      const done = res.trades.flatMap((t) => (t.exitI !== undefined && t.r !== undefined ? [{ dir: t.dir, r: t.r }] : []));
      cache = { key, res, bars, perf: perfStats(done) };
      // New signal on the latest closed bars → event list → Telegram / WhatsApp (src/notify/rules.ts).
      liveSignals(hdSig, res.trades.filter((x) => x.i >= closed.length - RECENT_BARS).map((x) => ({ key: `${closed[x.i]?.start}|${x.dir}`, text: signalLine('HA Doji', sym(), x.dir, x.entry, x.stop, x.target) })), !app.replaying && app.status?.state === 'live', (text) => app.pushEvent({ ts: Date.now(), level: 'signal', text }));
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
    // Step 1: the 100 EMA (white, as in the video).
    g.strokeStyle = 'rgba(255,255,255,0.85)';
    g.lineWidth = 1.5;
    g.beginPath();
    let started = false;
    for (let i = Math.max(0, N - 2000); i < N; i++) {
      if (i < S.p.emaLen) continue;
      const x = (X(i) + Xend(i)) / 2;
      if (x < -20 || x > tr.plotRight + 20) continue;
      const y = Y(c.res.ema[i]);
      if (!started) g.moveTo(x, y);
      else g.lineTo(x, y);
      started = true;
    }
    g.stroke();
    g.lineWidth = 1;
    g.font = '10px system-ui, sans-serif';
    const tag = (txt: string, x: number, y: number, col: string, base: CanvasTextBaseline = 'bottom') => {
      g.textBaseline = base;
      g.fillStyle = col;
      g.fillText(txt, x, y);
    };
    const label = (txt: string, x: number, y: number, bg: string) => {
      const w = g.measureText(txt).width + 8;
      g.fillStyle = bg;
      g.fillRect(x, y - 8, w, 16);
      g.fillStyle = '#fff';
      g.textBaseline = 'middle';
      g.fillText(txt, x + 4, y);
    };
    for (const t of c.res.trades.slice(-Math.max(1, S.setups))) {
      const B = t.dir === 1;
      // Step 3: the clean pullback candles, numbered.
      for (let k = 0; k < t.pullN; k++) {
        const i = t.pullFrom + k;
        const x = (X(i) + Xend(i)) / 2;
        const ha = c.res.ha[i];
        tag(String(k + 1), x - 3, B ? Y(ha.h) - 3 : Y(ha.l) + 3, '#ffd54f', B ? 'bottom' : 'top');
      }
      // Step 4: the high-volume doji, outlined.
      const d = c.res.ha[t.i];
      g.strokeStyle = '#ffd54f';
      g.lineWidth = 1.5;
      g.strokeRect(X(t.i) - 1, Y(d.h) - 1, Xend(t.i) - X(t.i) + 2, Y(d.l) - Y(d.h) + 2);
      g.lineWidth = 1;
      tag(`doji ${t.size.toFixed(1)}×`, X(t.i), B ? Y(d.l) + 4 : Y(d.h) - 4, '#ffd54f', B ? 'top' : 'bottom');
      // Steps 5–6: the position.
      if (dirFlipped('hadoji')) continue;
      const px0 = Xend(t.i);
      const px1 = t.exitI !== undefined ? Xend(t.exitI) : Math.max(px0 + 60, tr.plotRight - 8);
      g.fillStyle = 'rgba(239,83,80,0.25)';
      g.fillRect(px0, Math.min(Y(t.entry), Y(t.stop)), px1 - px0, Math.abs(Y(t.stop) - Y(t.entry)));
      g.fillStyle = 'rgba(0,230,118,0.20)';
      g.fillRect(px0, Math.min(Y(t.entry), Y(t.target)), px1 - px0, Math.abs(Y(t.target) - Y(t.entry)));
      const sd = Math.abs(t.entry - t.stop);
      const td = Math.abs(t.target - t.entry);
      label(`Stop: ${fmtP(sd)}`, px0 + 2, Y(t.stop) + (B ? 10 : -10), '#e53935');
      label(`Target: ${fmtP(td)} · RR ${(td / Math.max(1e-12, sd)).toFixed(2)}${t.exitI !== undefined ? ` → ${t.how === 'target' ? 'TP' : t.how === 'stop' ? 'SL' : 'closed'} ${(t.r ?? 0) >= 0 ? '+' : ''}${(t.r ?? 0).toFixed(2)}R` : ''}`, px0 + 2, Y(t.target) + (B ? -10 : 10), '#2e7d32');
    }
    g.restore();
    // The six-step rules checker (top right, stacked).
    if (S.panel) {
      const ck = hdChecklist(c.res, c.bars, S.p);
      const head = `${ck.head}${haOn() ? '' : ' · chart not on Heikin-Ashi (step 1: settings → Switch)'}${tf > 60_000 ? ' · built for the 1-minute chart' : ''}`;
      const lines = ck.checks.map((x) => `${x.mark} ${x.text}`);
      g.save();
      g.font = 'bold 11px Inter, system-ui, sans-serif';
      const w = Math.min(640, Math.max(g.measureText(head).width, ...lines.map((x) => g.measureText(x).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      const defX = Math.max(4, tr.plotRight - w - 8);
      publishRules('1m HA Doji Scalper', head, lines); // the rules checker goes with its Telegram / WhatsApp alerts
      const { x, y } = panelPos('haDojiMount:rules', defX, checklistTop(g.canvas, top, h), w, h);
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
  type Row = { info: SymbolInfo; st?: HdRow; price?: number; err?: string };
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'binance';
  let show = validShow(HD_SCAN_SHOW, loadShow('hadoji'));
  const settingsHtml = () => {
    const p = S.p;
    const sel = (k: string, cur: string | number, opts: Array<[string | number, string]>) => `<select data-hd="${k}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === String(cur) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    const num = (k: string, v: number, min: number, max: number, step: number) => `<input type="number" data-hd="${k}" value="${v}" min="${min}" max="${max}" step="${step}" style="width:62px">`;
    const chk = (k: string, v: boolean, l: string) => `<label><input type="checkbox" data-hd="${k}"${v ? ' checked' : ''}> ${l}</label>`;
    return `<details class="hd-set"><summary>⚙ Settings (the six steps, risk, display)</summary><div class="hd-grid">
      <label>① <button data-hd="useha">${haOn() ? '✓ Chart is on Heikin-Ashi' : 'Switch the chart to Heikin-Ashi'}</button></label>
      <label>① EMA length ${num('emaLen', p.emaLen, 2, 500, 1)}</label>
      <label>① EMA of ${sel('emaSrc', p.emaSrc, [['ha', 'Heikin-Ashi close (the video)'], ['real', 'real close']])}</label>
      <label>③ Clean candles at least ${num('minPull', p.minPull, 1, 20, 1)} · at most ${num('maxPull', p.maxPull, 0, 50, 1)} (0 = any)</label>
      <label>③ "No wick" tolerance ${num('wickTol', p.wickTol, 0, 0.5, 0.01)} × candle</label>
      <label>④ Doji body at most ${num('dojiBody', p.dojiBody, 0.05, 0.8, 0.05)} × range · wicks ≥ ${num('dojiWick', p.dojiWick, 0, 0.45, 0.05)}</label>
      <label>④ High volume: ${sel('sizeRule', p.sizeRule, [['any', 'bigger than one of'], ['all', 'bigger than all of']])} the last ${num('sizeN', p.sizeN, 1, 5, 1)}</label>
      <label>⑤ Stop beyond the ${sel('slSrc', p.slSrc, [['ha', 'Heikin-Ashi wick (the video)'], ['real', 'real wick']])} + ${num('slBuf', p.slBuf, 0, 2, 0.05)} × doji</label>
      <label>⑥ Reward : risk ${num('rr', p.rr, 0.5, 10, 0.25)} from ${sel('tpBase', p.tpBase, [['drawn', 'the drawn entry (the video)'], ['real', 'the real fill']])}</label>
      <label>Min reward : risk on the real fill ${num('minRR', p.minRR, 0, 5, 0.1)} (0 = the video)</label>
      <label>Close after ${num('maxHold', p.maxHold, 1, 1000, 1)} bars</label>
      <label>Session ${sel('session', p.session, [['any', 'any time (the video)'], ['nyam', 'NY AM 09:30–11:30'], ['london', 'London 03:00–05:00 NY']])}</label>
      <label>Sides ${sel('dirs', p.dirs, [['both', 'long and short'], ['long', 'long only'], ['short', 'short only']])}</label>
      <label>Trades on chart ${num('setups', S.setups, 1, 100, 1)}</label>
      <label>Scanner timeframe ${sel('scanTf', S.scanTf, [[60_000, '1m (the video)'], [180_000, '3m'], [300_000, '5m']])}</label>
      ${chk('panel', S.panel, 'Rules checker')}
      <button data-hd="reset">Defaults</button></div></details>`;
  };
  const render = () => {
    const sorted = [...rows].sort((a, b) => (b.st?.stage ?? -1) - (a.st?.stage ?? -1));
    const shown = show !== 'all' ? sorted.filter((r) => r.st && showsRow(HD_SCAN_SHOW, show, r.st)) : S.showAll ? sorted : sorted.filter((r) => r.st && (r.st.stage >= 3 || r.st.recent));
    for (const b of bodies)
      b.innerHTML = `<div class="hd-w"><div class="hd-bar"><b>${esc(kind || kindNow())}</b>
        <select data-hd="max">${[30, 80, 150, 400].map((n) => `<option value="${n}"${n === S.max ? ' selected' : ''}>${n === 400 ? 'All' : `Top ${n}`}</option>`).join('')}</select>
        ${running ? '<button data-hd="stop">■ Stop</button>' : '<button data-hd="scan" class="hd-go">Scan</button>'}
        ${showSelectHtml('hd', HD_SCAN_SHOW, show)}
        <label><input type="checkbox" data-hd="all"${S.showAll ? ' checked' : ''}> All</label>
        <button data-hd="chart" class="${S.enabled ? 'hd-on' : ''}">${S.enabled ? '✓ On chart' : 'Show on chart'}</button></div>
        <div class="hd-m">${esc(progress)} · Heikin-Ashi + ${S.p.emaLen} EMA · clean pullback ${S.p.minPull}+ → high-volume doji → stop at its wick → ${S.p.rr}:1</div>
        ${settingsHtml()}${perfPanelSettingsHtml('hadoji')}
        <table class="hd-t"><tr><th>Asset</th><th>Price</th><th>HA Doji Scalper</th><th></th></tr>${
          shown.length
            ? shown.map((r) => `<tr><td><b>${esc(r.info.symbol)}</b></td><td>${fmtP(r.price)}</td><td>${r.err ? `<span class="hd-m">${esc(r.err)}</span>` : r.st ? `<span class="${r.st.dir === -1 ? 'hd-s' : r.st.dir === 1 ? 'hd-b' : 'hd-m'}">${esc(r.st.label)}</span>` : '…'}</td><td><button data-hd="view" data-sym="${esc(r.info.symbol)}">📈</button></td></tr>`).join('')
            : `<tr><td colspan="4" class="hd-m">${!rows.length ? 'Press Scan.' : show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'Nothing at a clean pullback or a fresh signal (tick All to see every asset).'}</td></tr>`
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
            const fp = await fetchHistoryBars(feed, S.scanTf, grid, 600, ac.signal);
            const bars = toBars(fp.slice(0, -1));
            r.st = hdRow(runHaDoji(bars, S.p), bars, S.p);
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
    const act = t.closest<HTMLElement>('[data-hd]')?.dataset.hd;
    if (!act) return;
    if (e.type === 'change') {
      const v = (t as HTMLInputElement).value;
      const ck = (t as HTMLInputElement).checked;
      const p = S.p as unknown as Record<string, unknown>;
      const nv = Number(v);
      if (act === 'max') S.max = nv;
      else if (act === 'all') S.showAll = ck;
      else if (act === 'show') {
        show = validShow(HD_SCAN_SHOW, v);
        saveShow('hadoji', show);
        render();
        return;
      } else if (act === 'setups') S.setups = Math.max(1, Math.min(100, Math.round(nv) || 6));
      else if (act === 'scanTf') S.scanTf = nv || 60_000;
      else if (act === 'panel') S.panel = ck;
      else if (['emaSrc', 'sizeRule', 'slSrc', 'tpBase', 'session', 'dirs'].includes(act)) p[act] = v;
      else if (['emaLen', 'minPull', 'maxPull', 'wickTol', 'dojiBody', 'dojiWick', 'sizeN', 'slBuf', 'rr', 'minRR', 'maxHold'].includes(act)) {
        if (Number.isFinite(nv) && nv >= 0) p[act] = ['emaLen', 'minPull', 'maxPull', 'sizeN', 'maxHold'].includes(act) ? Math.round(nv) : nv;
      } else return;
      if (!['max', 'all', 'setups', 'panel'].includes(act)) rows = [];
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
    else if (act === 'useha') {
      useHa();
      render();
    } else if (act === 'chart') {
      setEnabled(!S.enabled);
      render();
    } else if (act === 'reset') {
      S.p = { ...HD_DEFAULTS };
      Object.assign(S, { setups: HD_UI_DEFAULTS.setups, panel: true, scanTf: HD_UI_DEFAULTS.scanTf });
      rows = [];
      cache = undefined;
      save();
      app.dirty = true;
      render();
    }
  };
  // The Report tab's ⚙ Inputs rewrote the settings: reload them, drop stale results, redraw.
  onSettingsChanged(HD_KEY, () => {
    Object.assign(S, loadHd());
    cache = undefined;
    rows = [];
    app.dirty = true;
    render();
  });
  if (!document.getElementById('hd-style')) {
    const st = document.createElement('style');
    st.id = 'hd-style';
    st.textContent = `.hd-w{display:flex;flex-direction:column;gap:6px;font-size:12px}.hd-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.hd-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.hd-m{color:var(--muted,#a8957d);font-size:11px}.hd-b{color:#26a69a}.hd-s{color:#ef5350}.hd-t{width:100%;border-collapse:collapse}
.hd-t th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.hd-t td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.hd-on{outline:1px solid var(--accent,#f2b705)}
.hd-set summary{cursor:pointer;color:var(--accent,#f2b705)}.hd-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:4px 12px;margin-top:6px}
.hd-grid label{display:flex;gap:6px;align-items:center;font-size:11px;flex-wrap:wrap}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'hadoji-scan',
        title: '🕯 HA Doji Scalper · scanner & settings',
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

  // Ribbon: Indicators & Strategies → HA Doji.
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    onBtn?.classList.toggle('hd-on', on);
    if (onBtn) onBtn.title = `1m Heikin-Ashi Doji Scalper on chart: ${on ? 'ON' : 'off'} — ${S.p.emaLen} EMA side, clean pullback, high-volume doji, stop at its wick, ${S.p.rr}:1`;
    // Step 1 of the checklist: switching it on puts the chart on Heikin-Ashi candles.
    if (on) useHa();
    save();
    app.dirty = true;
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="hdChartBtn"><span>🕯</span>HA Doji on chart</button><button class="rbig" id="hdScanBtn" title="1m Heikin-Ashi Doji Scalper on every asset of the market and its settings"><span>🔎</span>HA Doji scan · settings</button></div>' +
      '<div class="rcap">1m HA Doji Scalper</div>'; // no ':' — ribbon dropdown titles are split on it
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#hdChartBtn');
    // Right-click = this strategy's settings window (the settings are saved and shared with the chart and its scanners).
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'hadoji-scan' } }));
    });
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    group.querySelector('#hdScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'hadoji-scan' } })));
  }
  onBtn?.classList.toggle('hd-on', S.enabled);
  registerPerfPanel('hadoji', { label: '1m HA Doji Scalper', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    const c = S.enabled && !tr.priceBased ? latest() : undefined;
    if (!c) return;
    drawPerfPanel(g, tr, 'hadoji', 'HA DOJI SCALPER', c.perf, { dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.trades.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.exitI, x.how === 'time')) }, visible: () => S.enabled, extra: [['SIGNALS', String(c.res.trades.length)], ['EMA', `${S.p.emaLen} (${S.p.emaSrc === 'ha' ? 'HA close' : 'close'})`]] });
  };
  registerChartLayer('hadoji', { label: '1m HA Doji Scalper', isOn: () => S.enabled, off: () => setEnabled(false) });
}
