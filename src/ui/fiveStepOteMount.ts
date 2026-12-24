/**
 * 5-Step OTE (src/indicators/fiveStepOte.ts, Pack 22) on the chart and as a scanner
 * (Indicators & Strategies → "5-Step OTE on chart" / "5-Step OTE scan · settings"):
 *  - Chart, drawn like the video: the HTF "Imbalance" (green box), the swept recent high (black line) and "Sweep",
 *    the break of structure (red arrow from the last higher low), the trading range with the Fibonacci levels (100 /
 *    88.6 / 78.6 / 71 / 61.8 / 50 / 0 / −14.6 / −27.2 / −41.4 / −61.8 %), the grey OTE box (71–88.6 %) and the
 *    position — red stop box / green target box with "Stop: … Amount: …", "Target: … Amount: …" and the R:R — plus
 *    the video's checklist "1 - Key Level (Higher Timeframe) … 5 - OTE Entry" with ✓ / … / ✗ and a performance panel.
 *  - Scanner: the current state on every asset (entry timeframe history), with the Show filter by step.
 *  - Settings in the same window (and the Report's ⚙ Inputs).
 * Closed bars only. Nothing is traded.
 *
 * Usage (main.ts): mountFiveStepOte({ app, chart });
 */
import { liveSignals, LiveSignalState, publishRules, RECENT_BARS, signalLine } from '../notify/rules';
import type { OrderflowApp } from '../app';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import { OTE_DEFAULTS, OTE_FIBS, OteBar, oteChecklist, oteHtf, oteLevel, OteParams, OteResult, OteSetup, runFiveStepOte } from '../indicators/fiveStepOte';
import { perfStats, PerfStats } from '../indicators/perfStats';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { checklistTop, dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { loadShow, saveShow, ShowDefs, showSelectHtml, showsRow, validShow } from './scanShowSets';
import { onSettingsChanged } from './settingsBus';
import { panelPos } from './panelDrag';

export const OTE5_KEY = 'trademax.ote5.v1';
export interface Ote5Ui {
  enabled: boolean;
  /** Setups drawn on the chart (the latest ones). */
  setups: number;
  /** Risk amount shown in the position labels (the video: 750). */
  riskAmount: number;
  panel: boolean;
  /** Scanner: entry timeframe and how many assets. */
  scanTf: number;
  max: number;
  showAll: boolean;
  p: OteParams;
}
export const OTE5_UI_DEFAULTS: Ote5Ui = { enabled: false, setups: 3, riskAmount: 750, panel: true, scanTf: 300_000, max: 80, showAll: false, p: { ...OTE_DEFAULTS } };
export function loadOte5(): Ote5Ui {
  try {
    const raw = JSON.parse(localStorage.getItem(OTE5_KEY) ?? '{}') as Partial<Ote5Ui>;
    return { ...OTE5_UI_DEFAULTS, ...raw, p: { ...OTE_DEFAULTS, ...(raw.p ?? {}) } };
  } catch {
    return { ...OTE5_UI_DEFAULTS, p: { ...OTE_DEFAULTS } };
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Number(v.toPrecision(6)).toString());
const tfName = (ms: number) => (ms >= 86_400_000 ? `${ms / 86_400_000}D` : ms >= 3_600_000 ? `${ms / 3_600_000}H` : `${ms / 60_000}m`);
const pct = (x: number) => `${Number((x * 100).toFixed(1))}%`;
const toBars = (bs: readonly FootprintBar[]): OteBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
const sideW = (d: 1 | -1) => (d === 1 ? 'LONG' : 'SHORT');

/** One row of the scanner / the checklist: the latest setup's state, or a live imbalance price is in. */
export interface Ote5State {
  stage: 0 | 1 | 2 | 3 | 4 | 5;
  label: string;
  dir?: 1 | -1;
  setup?: OteSetup;
}
export function ote5State(r: OteResult, bars: readonly OteBar[], entryLevel = OTE_DEFAULTS.entry, recentBars = 60): Ote5State {
  const n = bars.length;
  const s = r.setups[r.setups.length - 1];
  const live = s && (s.status === 'swept' || s.status === 'order' || s.status === 'bos' || s.status === 'filled');
  if (s && live) {
    const lab =
      s.status === 'swept'
        ? `${sideW(s.dir)} · liquidity swept — waiting for the break of structure`
        : s.status === 'filled'
          ? `IN TRADE ${sideW(s.dir)} · entry ${fmtP(s.entry)} · SL ${fmtP(s.stop)} · TP ${fmtP(s.target)}`
          : `${sideW(s.dir)} · OTE order at ${fmtP(s.entry)} (${pct(entryLevel)}) · SL ${fmtP(s.stop)} · TP ${fmtP(s.target)} · ${s.rr?.toFixed(2)}R`;
    return { stage: s.stage, label: lab, dir: s.dir, setup: s };
  }
  if (s && s.status === 'done' && s.exitI !== undefined && n - 1 - s.exitI <= recentBars) return { stage: 5, label: `${sideW(s.dir)} ${s.how === 'target' ? 'hit TP' : s.how === 'stop' ? 'hit SL' : 'closed'} (${(s.r ?? 0) >= 0 ? '+' : ''}${(s.r ?? 0).toFixed(2)}R)`, dir: s.dir, setup: s };
  const last = bars[n - 1];
  const z = last && [...r.zones].reverse().find((x) => x.end === undefined && !x.used && last.h >= x.bot && last.l <= x.top);
  if (z) return { stage: 1, label: `price in a ${z.dir === -1 ? 'bearish' : 'bullish'} imbalance ${fmtP(z.bot)}–${fmtP(z.top)} — waiting for a sweep`, dir: z.dir };
  return { stage: 0, label: r.zones.some((x) => x.end === undefined && !x.used) ? 'imbalance live — price not in it' : 'no live imbalance' };
}
export const OTE5_SCAN_SHOW: ShowDefs<Ote5State> = [
  ['key', '1 · Price in a key level (HTF imbalance) or later', (s) => s.stage >= 1],
  ['sweep', '2 · Liquidity swept or later', (s) => s.stage >= 2],
  ['bos', '3 · Break of structure or later', (s) => s.stage >= 3],
  ['order', '4 · Range measured · OTE order waiting', (s) => s.stage === 4],
  ['trade', '5 · Filled at the OTE (in trade) or done', (s) => s.stage === 5],
  ['long', 'Long', (s) => s.stage >= 1 && s.dir === 1],
  ['short', 'Short', (s) => s.stage >= 1 && s.dir === -1],
];

export function mountFiveStepOte(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const oteSig: LiveSignalState = {};
  const sym = () => app.feed?.symbol ?? '';
  const S = loadOte5();
  const save = () => {
    try {
      localStorage.setItem(OTE5_KEY, JSON.stringify(S));
    } catch {
      /* storage unavailable */
    }
  };

  // ── Chart ──
  let cache: { key: string; res: OteResult; bars: OteBar[]; perf: PerfStats } | undefined;
  const latest = () => {
    const closed = ((app.fp?.bars ?? []) as FootprintBar[]).slice(0, -1);
    if (closed.length < 30) return undefined;
    const last = closed[closed.length - 1];
    const key = `${JSON.stringify(S.p)}|${closed.length}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toBars(closed);
      const res = runFiveStepOte(bars, S.p);
      const done = res.setups.flatMap((x) => (x.status === 'done' && x.r !== undefined ? [{ dir: x.dir, r: x.r }] : []));
      cache = { key, res, bars, perf: perfStats(done) };
      // New signal on the latest closed bars → event list → Telegram / WhatsApp (src/notify/rules.ts).
      liveSignals(oteSig, res.setups.flatMap((x) => { const at = x.fillI ?? x.r0I ?? x.bos?.i ?? x.sweepI; return x.entry !== undefined && x.stop !== undefined && at >= closed.length - RECENT_BARS ? [{ key: `${closed[x.sweepI]?.start}|${x.dir}|${x.fillI !== undefined ? 'fill' : 'order'}`, text: signalLine('5-Step OTE', sym(), x.dir, x.entry, x.stop, x.target, x.fillI !== undefined ? 'filled' : 'limit order in the OTE zone') }] : []; }), !app.replaying && app.status?.state === 'live', (text) => app.pushEvent({ ts: Date.now(), level: 'signal', text }));
    }
    return cache;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const c = latest();
    if (!c) return;
    const tf = app.cfg.timeframeMs || 300_000;
    const top = tr.priceTop ?? 0;
    const N = c.bars.length;
    const X = (i: number) => tr.tsToX(c.bars[Math.max(0, Math.min(i, N - 1))].t);
    const Xend = (i: number) => tr.tsToX(c.bars[Math.max(0, Math.min(i, N - 1))].t + tf);
    const Y = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    g.font = '11px system-ui, sans-serif';
    const line = (x0: number, x1: number, y: number, col: string, w = 1) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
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
      g.font = '11px system-ui, sans-serif';
    };
    const shown = c.res.setups.slice(-Math.max(1, S.setups));
    // Step 1: the imbalances of the shown setups and the live ones.
    const zs = new Set(shown.map((s) => s.zone));
    for (const z of c.res.zones) if (z.end === undefined && !z.used) zs.add(z);
    for (const z of zs) {
      const x0 = tr.tsToX(z.t0);
      const x1 = z.end !== undefined ? Xend(z.end) : tr.plotRight;
      if (x1 < 0) continue;
      g.fillStyle = 'rgba(129,199,132,0.22)';
      g.fillRect(x0, Y(z.top), x1 - x0, Y(z.bot) - Y(z.top));
      tag('Imbalance', Math.max(x0, 4) + 4, (Y(z.top) + Y(z.bot)) / 2, '#a5d6a7', 'middle');
    }
    for (const s of shown) {
      const d = s.dir;
      // Step 2: the swept recent high / low (black line) and the sweep.
      line(X(s.swept.i), Xend(s.sweepI) + 20, Y(s.swept.p), '#e0e0e0', 1.5);
      tag(d === -1 ? 'recent high' : 'recent low', X(s.swept.i), Y(s.swept.p) + (d === -1 ? -3 : 3), '#bdbdbd', d === -1 ? 'bottom' : 'top');
      tag('Sweep', (X(s.r100I) + Xend(s.r100I)) / 2 - 14, Y(s.r100) + (d === -1 ? -4 : 4), '#ffb74d', d === -1 ? 'bottom' : 'top');
      // Step 3: the break of structure — the red arrow from the last higher low (lower high for a long).
      if (s.bos) {
        const ax0 = X(s.bos.from);
        const ax1 = Xend(s.bos.i) + 12;
        const ay = Y(s.bos.p);
        line(ax0, ax1, ay, '#ef5350', 1.5);
        g.fillStyle = '#ef5350';
        g.beginPath();
        g.moveTo(ax1, ay);
        g.lineTo(ax1 - 7, ay - 4);
        g.lineTo(ax1 - 7, ay + 4);
        g.fill();
        tag('BOS', ax1 + 3, ay, '#ef5350', 'middle');
      }
      // Step 4: the trading range with the Fibonacci levels; Step 5: the OTE box and the position.
      if (s.bos && s.r0 !== undefined) {
        const fx0 = X(s.r100I);
        const end = s.exitI ?? (s.status === 'cancelled' ? Math.min(N - 1, s.bos.i + 20) : N - 1);
        const fx1 = Math.max(Xend(end) + 30, Xend(s.bos.i) + 60);
        for (const f of OTE_FIBS) {
          const py = Y(oteLevel(s, s.r0, f));
          const col = f === 0.5 ? '#748ffc' : f === 0.71 || f === 0.786 || f === 0.886 ? '#ef5350' : f === 1 || f === 0 ? '#e0e0e0' : '#9e9e9e';
          line(fx0, fx1, py, col, f === 1 || f === 0 ? 1.5 : 1);
          tag(`${(f * 100).toFixed(2)}%`, fx1 + 4, py, col, 'middle');
        }
        const ox0 = Xend(s.bos.i);
        const ox1 = s.fillI !== undefined ? Xend(s.fillI) : fx1;
        g.fillStyle = 'rgba(189,189,189,0.35)';
        g.fillRect(ox0, Y(oteLevel(s, s.r0, 0.886)), ox1 - ox0, Y(oteLevel(s, s.r0, 0.71)) - Y(oteLevel(s, s.r0, 0.886)));
        tag('OTE', (ox0 + ox1) / 2 - 10, (Y(oteLevel(s, s.r0, 0.886)) + Y(oteLevel(s, s.r0, 0.71))) / 2, '#e0e0e0', 'middle');
        if (!dirFlipped('ote5') && s.entry !== undefined && s.stop !== undefined && s.target !== undefined && s.status !== 'cancelled') {
          const px0 = s.fillI !== undefined ? X(s.fillI) : ox0;
          const px1 = s.exitI !== undefined ? Xend(s.exitI) : Math.max(px0 + 80, fx1 - 40);
          g.fillStyle = 'rgba(239,83,80,0.28)';
          g.fillRect(px0, Math.min(Y(s.entry), Y(s.stop)), px1 - px0, Math.abs(Y(s.stop) - Y(s.entry)));
          g.fillStyle = 'rgba(102,187,106,0.25)';
          g.fillRect(px0, Math.min(Y(s.entry), Y(s.target)), px1 - px0, Math.abs(Y(s.target) - Y(s.entry)));
          const sd = Math.abs(s.stop - s.entry);
          const td = Math.abs(s.target - s.entry);
          const rr = td / Math.max(1e-12, sd);
          label(`Stop: ${fmtP(sd)} (${((sd / s.entry) * 100).toFixed(3)}%), Amount: ${S.riskAmount.toLocaleString('en-US')}`, px0, Y(s.stop) + (d === -1 ? -10 : 10), '#e53935');
          label(`Target: ${fmtP(td)} (${((td / s.entry) * 100).toFixed(3)}%), Amount: ${(S.riskAmount * rr).toLocaleString('en-US', { maximumFractionDigits: 2 })}`, px0, Y(s.target) + (d === -1 ? 10 : -10), '#43a047');
          label(`${s.fillI !== undefined ? 'Filled' : 'Order'} ${d === -1 ? 'SELL' : 'BUY'} ${fmtP(s.entry)} · Risk/Reward Ratio: ${rr.toFixed(2)}${s.exitI !== undefined ? ` → ${s.how === 'target' ? 'TP' : s.how === 'stop' ? 'SL' : 'closed'} ${(s.r ?? 0) >= 0 ? '+' : ''}${(s.r ?? 0).toFixed(2)}R` : ''}`, px0, Y(s.entry) + (d === -1 ? 12 : -12), s.how === 'stop' ? '#e53935' : '#2e7d32');
        }
      }
    }
    g.restore();
    // The rules checker (top right, stacked with the other checklists): each step ✓ met · … waiting (and for what) · ✗ failed.
    if (S.panel) {
      const ck = oteChecklist(c.res, c.bars, S.p);
      g.save();
      g.font = 'bold 11px Inter, system-ui, sans-serif';
      const lines = ck.checks.map((x) => `${x.mark} ${x.text}`);
      const w = Math.min(620, Math.max(g.measureText(ck.head).width, ...lines.map((x) => g.measureText(x).width)) + 18);
      const h = (lines.length + 1) * 14 + 10;
      publishRules('5-Step OTE', ck.head, lines); // the rules checker goes with its Telegram / WhatsApp alerts
      const { x, y } = panelPos('fiveStepOteMount:checker', Math.max(4, tr.plotRight - w - 8), checklistTop(g.canvas, top, h), w, h);
      g.fillStyle = 'rgba(19,23,34,.88)';
      g.beginPath();
      g.roundRect?.(x, y, w, h, 6);
      g.fill();
      g.textBaseline = 'alphabetic';
      g.fillStyle = '#ffb74d';
      g.fillText(ck.head, x + 8, y + 16);
      g.font = '11px Inter, system-ui, sans-serif';
      ck.checks.forEach((k, j) => {
        g.fillStyle = k.mark === '✓' ? '#d1d4dc' : k.mark === '✗' ? '#ff8a80' : '#8a8f9c';
        g.fillText(lines[j], x + 8, y + 30 + j * 14, w - 14);
      });
      g.restore();
    }
  };

  // ── Scanner + settings window ──
  type Row = { info: SymbolInfo; st?: Ote5State; price?: number; err?: string };
  let rows: Row[] = [];
  let kind = '';
  let running: AbortController | undefined;
  let progress = '';
  const bodies = new Set<HTMLElement>();
  const kindNow = () => app.feed?.feedKind ?? (document.getElementById('feed') as HTMLSelectElement | null)?.value ?? 'binance';
  let show = validShow(OTE5_SCAN_SHOW, loadShow('ote5'));
  const settingsHtml = () => {
    const p = S.p;
    const sel = (k: string, cur: number | string, opts: Array<[number | string, string]>) => `<select data-o5="${k}">${opts.map(([v, l]) => `<option value="${v}"${String(v) === String(cur) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
    const num = (k: string, v: number, min: number, max: number, step: number) => `<input type="number" data-o5="${k}" value="${v}" min="${min}" max="${max}" step="${step}" style="width:62px">`;
    const chk = (k: string, v: boolean, l: string) => `<label><input type="checkbox" data-o5="${k}"${v ? ' checked' : ''}> ${l}</label>`;
    return `<details class="o5-set"><summary>⚙ Settings (steps, entry, risk, display)</summary><div class="o5-grid">
      <label>1 · Key level timeframe ${sel('htf', p.htf, [[0, 'Auto (1m→15m, 5m→1H, 15m→4H)'], [900_000, '15m'], [3_600_000, '1H'], [14_400_000, '4H'], [86_400_000, '1D']])}</label>
      <label>Imbalance min size ${num('fvgAtr', p.fvgAtr, 0, 5, 0.05)} × HTF ATR</label>
      <label>Imbalance max age ${num('maxAgeHtf', p.maxAgeHtf, 1, 500, 1)} HTF candles</label>
      <label>2 · Swept swing: bars each side ${num('sweepLen', p.sweepLen, 1, 20, 1)}</label>
      ${chk('wickClose', p.wickClose, 'Sweep candle must close back (wick only)')}
      <label>3 · Structure swing: bars each side ${num('bosLen', p.bosLen, 1, 20, 1)}</label>
      <label>BOS within ${num('bosBars', p.bosBars, 1, 500, 1)} bars of the sweep</label>
      <label>5 · Entry ${sel('entry', p.entry, [[0.71, '71% (the video)'], [0.786, '78.6%'], [0.886, '88.6%'], [0.618, '61.8%']])}</label>
      <label>Target ${sel('target', p.targetR > 0 ? 'r' : p.target, [[0, 'Range low 0% (the video)'], [-0.146, '−14.6%'], [-0.272, '−27.2%'], [-0.414, '−41.4%'], ['r', 'Fixed R']])}</label>
      <label>Fixed R ${num('targetR', p.targetR, 0, 20, 0.5)} (0 = off)</label>
      <label>Stop beyond the high ${num('stopBuf', p.stopBuf, 0, 1, 0.01)} × range</label>
      <label>Min reward : risk ${num('minRR', p.minRR, 0, 20, 0.1)}</label>
      <label>Order expires after ${num('expiryBars', p.expiryBars, 1, 1000, 1)} bars</label>
      <label>Close a trade after ${num('maxHold', p.maxHold, 1, 5000, 1)} bars</label>
      <label>Sides ${sel('dirs', p.dirs, [['both', 'long and short'], ['long', 'long only'], ['short', 'short only']])}</label>
      <label>Setups on chart ${num('setups', S.setups, 1, 50, 1)}</label>
      <label>Risk amount shown ${num('riskAmount', S.riskAmount, 1, 1e7, 1)}</label>
      <label>Scanner timeframe ${sel('scanTf', S.scanTf, [[60_000, '1m'], [300_000, '5m'], [900_000, '15m']])}</label>
      ${chk('panel', S.panel, 'Rules checker')}
      <button data-o5="reset">Defaults</button></div></details>`;
  };
  const rank = (r: Row) => (r.st ? (r.st.setup?.status === 'filled' ? 0 : r.st.stage === 4 ? 1 : r.st.stage === 3 ? 2 : r.st.stage === 2 ? 3 : r.st.stage === 1 ? 4 : r.st.stage === 5 ? 5 : 6) : 7);
  const render = () => {
    const sorted = [...rows].sort((a, b) => rank(a) - rank(b));
    const shown = show !== 'all' ? sorted.filter((r) => r.st && showsRow(OTE5_SCAN_SHOW, show, r.st)) : S.showAll ? sorted : sorted.filter((r) => r.st && r.st.stage >= 1);
    for (const b of bodies)
      b.innerHTML = `<div class="o5-w"><div class="o5-bar"><b>${esc(kind || kindNow())}</b>
        <select data-o5="max">${[30, 80, 150, 400].map((n) => `<option value="${n}"${n === S.max ? ' selected' : ''}>${n === 400 ? 'All' : `Top ${n}`}</option>`).join('')}</select>
        ${running ? '<button data-o5="stop">■ Stop</button>' : '<button data-o5="scan" class="o5-go">Scan</button>'}
        ${showSelectHtml('o5', OTE5_SCAN_SHOW, show)}
        <label><input type="checkbox" data-o5="all"${S.showAll ? ' checked' : ''}> All</label>
        <button data-o5="chart" class="${S.enabled ? 'o5-on' : ''}">${S.enabled ? '✓ On chart' : 'Show on chart'}</button></div>
        <div class="o5-m">${esc(progress)} · ${tfName(S.scanTf)} bars · key level ${tfName(oteHtf(S.scanTf, S.p.htf))} · imbalance → sweep → BOS → range → OTE ${pct(S.p.entry)}</div>
        ${settingsHtml()}${perfPanelSettingsHtml('ote5')}
        <table class="o5-t"><tr><th>Asset</th><th>Price</th><th>Step</th><th>5-Step OTE</th><th></th></tr>${
          shown.length
            ? shown.map((r) => `<tr><td><b>${esc(r.info.symbol)}</b></td><td>${fmtP(r.price)}</td><td>${r.st ? `${r.st.stage}/5` : ''}</td><td>${r.err ? `<span class="o5-m">${esc(r.err)}</span>` : r.st ? `<span class="${r.st.dir === -1 ? 'o5-s' : r.st.dir === 1 ? 'o5-b' : 'o5-m'}">${esc(r.st.label)}</span>` : '…'}</td><td><button data-o5="view" data-sym="${esc(r.info.symbol)}">📈</button></td></tr>`).join('')
            : `<tr><td colspan="5" class="o5-m">${!rows.length ? 'Press Scan.' : show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'Nothing at a key level right now (tick All to see every asset).'}</td></tr>`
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
            r.st = ote5State(runFiveStepOte(bars, S.p), bars, S.p.entry);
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
    const act = t.closest<HTMLElement>('[data-o5]')?.dataset.o5;
    if (!act) return;
    if (e.type === 'change') {
      const v = (t as HTMLInputElement).value;
      const ck = (t as HTMLInputElement).checked;
      const p = S.p as unknown as Record<string, unknown>;
      const nv = Number(v);
      if (act === 'max') S.max = nv;
      else if (act === 'all') S.showAll = ck;
      else if (act === 'show') {
        show = validShow(OTE5_SCAN_SHOW, v);
        saveShow('ote5', show);
        render();
        return;
      } else if (act === 'setups') S.setups = Math.max(1, Math.min(50, Math.round(nv) || 3));
      else if (act === 'riskAmount') S.riskAmount = Math.max(1, nv || 750);
      else if (act === 'scanTf') S.scanTf = nv || 300_000;
      else if (act === 'panel') S.panel = ck;
      else if (act === 'dirs') p.dirs = v;
      else if (act === 'wickClose') p.wickClose = ck;
      else if (act === 'target') {
        if (v === 'r') p.targetR = (p.targetR as number) > 0 ? p.targetR : 2;
        else {
          p.target = nv;
          p.targetR = 0;
        }
      } else if (['htf', 'fvgAtr', 'maxAgeHtf', 'sweepLen', 'bosLen', 'bosBars', 'entry', 'targetR', 'stopBuf', 'minRR', 'expiryBars', 'maxHold'].includes(act)) {
        if (Number.isFinite(nv) && nv >= 0) p[act] = ['sweepLen', 'bosLen', 'bosBars', 'maxAgeHtf', 'expiryBars', 'maxHold'].includes(act) ? Math.max(1, Math.round(nv)) : nv;
      } else return;
      if (!['max', 'all', 'setups', 'riskAmount', 'panel'].includes(act)) rows = [];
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
      S.p = { ...OTE_DEFAULTS };
      Object.assign(S, { setups: OTE5_UI_DEFAULTS.setups, riskAmount: OTE5_UI_DEFAULTS.riskAmount, panel: true, scanTf: OTE5_UI_DEFAULTS.scanTf });
      rows = [];
      cache = undefined;
      save();
      app.dirty = true;
      render();
    }
  };
  // The Report tab's ⚙ Inputs rewrote the settings: reload them, drop stale results, redraw.
  onSettingsChanged(OTE5_KEY, () => {
    Object.assign(S, loadOte5());
    cache = undefined;
    rows = [];
    app.dirty = true;
    render();
  });
  if (!document.getElementById('o5-style')) {
    const st = document.createElement('style');
    st.id = 'o5-style';
    st.textContent = `.o5-w{display:flex;flex-direction:column;gap:6px;font-size:12px}.o5-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.o5-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.o5-m{color:var(--muted,#a8957d);font-size:11px}.o5-b{color:#26a69a}.o5-s{color:#ef5350}.o5-t{width:100%;border-collapse:collapse}
.o5-t th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.o5-t td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}.o5-on{outline:1px solid var(--accent,#f2b705)}
.o5-set summary{cursor:pointer;color:var(--accent,#f2b705)}.o5-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:4px 12px;margin-top:6px}
.o5-grid label{display:flex;gap:6px;align-items:center;font-size:11px}`;
    document.head.append(st);
  }
  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'ote5-scan',
        title: '🎯 5-Step OTE · scanner & settings',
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

  // Ribbon: Indicators & Strategies → 5-Step OTE.
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    onBtn?.classList.toggle('o5-on', on);
    if (onBtn) onBtn.title = `5-Step OTE on chart: ${on ? 'ON' : 'off'} — HTF imbalance, liquidity sweep, break of structure, range, ${pct(S.p.entry)} OTE entry`;
    save();
    app.dirty = true;
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const group = document.createElement('div');
    group.className = 'rgroup';
    group.innerHTML =
      '<div class="rrow"><button class="rbig" id="ote5ChartBtn"><span>🎯</span>5-Step OTE on chart</button><button class="rbig" id="ote5ScanBtn" title="5-Step OTE on every asset of the market and its settings"><span>🔎</span>5-Step OTE scan · settings</button></div>' +
      '<div class="rcap">5-Step OTE</div>'; // no ':' — ribbon dropdown titles are split on it
    pane.append(group);
    onBtn = group.querySelector<HTMLButtonElement>('#ote5ChartBtn');
    // Right-click = this strategy's settings window (the settings are saved and shared with the chart and its scanners).
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'ote5-scan' } }));
    });
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    group.querySelector('#ote5ScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'ote5-scan' } })));
  }
  setEnabled(S.enabled);
  registerPerfPanel('ote5', { label: '5-Step OTE', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    const c = S.enabled && !tr.priceBased ? latest() : undefined;
    if (!c) return;
    const all = c.res.setups.length;
    const filled = c.res.setups.filter((x) => x.fillI !== undefined).length;
    drawPerfPanel(g, tr, 'ote5', '5-STEP OTE', c.perf, { dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.setups.map((x) => dirTrade(x.dir, x.fillI, x.entry, x.stop, x.target, x.exitI, x.how === 'time')) }, visible: () => S.enabled, extra: [['SETUPS', String(all)], ['FILLED AT THE OTE', all ? `${Math.round((filled / all) * 100)} %` : '–'], ['KEY LEVEL TF', tfName(c.res.htf)]] });
  };
  registerChartLayer('ote5', { label: '5-Step OTE', isOn: () => S.enabled, off: () => setEnabled(false) });
}
