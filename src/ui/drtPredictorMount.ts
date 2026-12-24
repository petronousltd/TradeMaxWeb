/**
 * DRT Predictor on the chart and as a scanner (Indicators & Strategies → DRT group: "DRT Predictor" / "Predictor scan").
 * Draws src/indicators/drtPredictor.ts as the lesson does (Pack 9, Ali Khan): the dealing range with its DR high / low
 * (blue), 75 / 25 DRT (orange) and 50 DRT fair value (red), the four zones (extreme premium red, extreme discount green;
 * the zone price is in shows full colour, the others faded), the initial consolidation box with its −1…−n (or +1…+n)
 * deviation lines and ★ confluence, the DRT order blocks with their mean threshold and respected / failed state, the
 * fair value gaps with consequent encroachment, internal range liquidity ($), EQH / EQL, BSL / SSL, the 9:00 a.m.
 * New York lines with the 9 AM turn, and the SELL / BUY programs with entry, stop and targets. Closed bars only.
 * The scanner runs the same on every asset of the chart's market: programs in trade / recent, price at a live OB in an
 * extreme zone (watch), the zone %, the nearest deviation and the 9 AM turn. Nothing is traded.
 *
 * Usage (main.ts, after mountDrtHhLl): mountDrtPredictor({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { FootprintBar, PriceGrid } from '../core/types';
import { fetchHistoryBars } from '../feeds/history';
import { createFeed } from '../feeds/registry';
import { fetchSymbols, SymbolInfo } from '../feeds/symbols';
import type { DrtBar } from '../indicators/drt';
import { DEFAULT_PRED, PredParams, PredResult, PredStatus, predictorStatus, runDrtPredictor } from '../indicators/drtPredictor';
import type { ChartView } from './chart';
import { registerChartLayer } from './chartLayers';
import { perfStats } from '../indicators/perfStats';
import { dirFlipped, dirTrade, drawPerfPanel, perfPanelSettingsHtml, registerPerfPanel } from './perfPanel';
import { drawDrtOnHiLo, drtAnchorOn, mountDrtAnchorButton } from './drtAnchor';
import { TIMEFRAMES } from '../core/timeframes';
import { onSettingsChanged } from './settingsBus';
import { DRT_PRED_SCAN_SHOW, loadShow, saveShow, showSelectHtml, showsRow, validShow } from './scanShowSets';

const KEY = 'trademax.drtPredictor.v1';
const TFS = TIMEFRAMES; // every timeframe, 1s … 1M (core/timeframes)
type Layer = 'zones' | 'devs' | 'obs' | 'fvg' | 'liq' | 'nine' | 'programs' | 'eighths';
const LAYERS: Array<[Layer, string]> = [
  ['zones', 'Zones'],
  ['devs', 'Consolidation + deviations'],
  ['obs', 'Order blocks + MT'],
  ['fvg', 'FVG + CE'],
  ['liq', 'Liquidity ($, EQH / EQL)'],
  ['nine', '9:00 a.m. lines'],
  ['programs', 'SELL / BUY programs'],
  ['eighths', 'Eighths'],
];

export interface DrtPredSettings {
  enabled: boolean;
  layers: Record<Layer, boolean>;
  pivot: number;
  target: PredParams['target'];
  require9am: boolean;
  tf: number;
  max: number;
  showAll: boolean;
}
export const DRT_PRED_DEFAULTS: DrtPredSettings = {
  enabled: false,
  layers: { zones: true, devs: true, obs: true, fvg: true, liq: true, nine: true, programs: true, eighths: false },
  pivot: 10,
  target: '50',
  require9am: false,
  tf: 14_400_000,
  max: 80,
  showAll: false,
};

const toDrt = (bs: readonly FootprintBar[]): DrtBar[] => bs.map((b) => ({ t: b.start, o: b.open, h: b.high, l: b.low, c: b.close }));
const paramsOf = (s: Pick<DrtPredSettings, 'pivot' | 'target' | 'require9am'>): PredParams => ({ ...DEFAULT_PRED, pivot: s.pivot, target: s.target, require9am: s.require9am });
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtP = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? '—' : Math.abs(v) >= 1000 ? v.toFixed(2) : Math.abs(v) >= 10 ? v.toFixed(3) : Number(v.toPrecision(6)).toString());
const RANK: Record<PredStatus['kind'], number> = { trade: 0, signal: 1, watch: 2, none: 3 };
const zoneTxt = (r: PredResult) => (r.zone ? `Price at ${Number.isFinite(r.zone.pct) ? Math.round(r.zone.pct) : '—'}% → ${r.zone.zone.toUpperCase()}` : '');

export function mountDrtPredictor(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S: DrtPredSettings = (() => {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DrtPredSettings>;
      return { ...DRT_PRED_DEFAULTS, ...v, layers: { ...DRT_PRED_DEFAULTS.layers, ...(v.layers ?? {}) } };
    } catch {
      return { ...DRT_PRED_DEFAULTS, layers: { ...DRT_PRED_DEFAULTS.layers } };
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
  let cache: { key: string; res: PredResult; bars: DrtBar[] } | undefined;
  const chartTf = () => app.cfg.timeframeMs || 60_000;
  const state = () => {
    const all = (app.fp?.bars ?? []) as FootprintBar[];
    const closed = all.slice(0, -1); // the forming bar is left out: nothing repaints
    if (closed.length < 60) return undefined;
    const last = closed[closed.length - 1];
    const key = `${S.pivot}|${S.target}|${S.require9am}|${closed.length}|${closed[0].start}|${last.start}|${last.close}`;
    if (cache?.key !== key) {
      const bars = toDrt(closed);
      cache = { key, res: runDrtPredictor(bars, paramsOf(S)), bars };
    }
    return cache;
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    // 📍 On chart H / L: the DRT Predictor fib (zones, consolidation + deviations, program) on the chart's H / L labels.
    if (drtAnchorOn() && drawDrtOnHiLo(g, tr, app, { kind: 'drtpredfib', target: S.target })) return;
    const cs = state();
    if (!cs?.res.range || !cs.res.levels) return;
    const { res, bars } = cs;
    const R = res.range!;
    const lv = res.levels!;
    const tf = chartTf();
    const top = tr.priceTop ?? 0;
    const yOf = (p: number) => Math.round(tr.pToY(p)) + 0.5;
    const xAt = (i: number) => tr.tsToX(bars[Math.max(0, Math.min(bars.length - 1, i))].t);
    const xR = tr.plotRight;
    const x0 = Math.max(0, xAt(R.startI));
    const L = S.layers;
    g.save();
    g.beginPath();
    g.rect(0, top, tr.plotRight, tr.priceBottom - top);
    g.clip();
    g.font = '10px system-ui, sans-serif';
    g.textBaseline = 'middle';

    // Zones (the one price is in at full colour, the others faded).
    if (L.zones) {
      const z = res.zone?.zone;
      const band = (a: number, b: number, rgb: string, on: number, off: number, live: boolean) => {
        g.fillStyle = `rgba(${rgb},${live ? on : off})`;
        g.fillRect(x0, yOf(b), xR - x0, yOf(a) - yOf(b));
      };
      // Pack 9 §2.3: extreme premium #f23645 at 55 % transparency, premium / discount at 88 %, extreme discount
      // #4cff4c at 45 %; zones price has left fade to 85 % transparency.
      band(lv.l75, lv.hi, '242,54,69', 0.45, 0.15, z === 'extreme premium');
      band(lv.l50, lv.l75, '242,54,69', 0.12, 0.03, z === 'premium');
      band(lv.l25, lv.l50, '76,255,76', 0.12, 0.025, z === 'discount');
      band(lv.lo, lv.l25, '76,255,76', 0.55, 0.15, z === 'extreme discount');
    }
    // DRT lines.
    const hline = (p: number, color: string, text: string, w = 1, dash: number[] = [], xs = x0) => {
      const y = yOf(p);
      g.strokeStyle = color;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(xs, y);
      g.lineTo(xR, y);
      g.stroke();
      g.setLineDash([]);
      if (text) {
        g.textAlign = 'right';
        g.fillStyle = color;
        g.fillText(text, xR - 4, y - 7);
      }
    };
    hline(lv.hi, '#2962ff', `DR high ${fmtP(lv.hi)}${R.wickHi !== undefined ? ' (equal highs — stop run)' : ''}`, 1.5);
    hline(lv.l75, '#ff9800', `75 DRT ${fmtP(lv.l75)}`);
    hline(lv.l50, '#f23645', `50 DRT · fair value ${fmtP(lv.l50)}`, 1.2);
    hline(lv.l25, '#ff9800', `25 DRT ${fmtP(lv.l25)}`);
    hline(lv.lo, '#2962ff', `DR low ${fmtP(lv.lo)}${R.wickLo !== undefined ? ' (equal lows — stop run)' : ''}`, 1.5);
    if (L.eighths) for (const p of lv.eighths) hline(p, 'rgba(160,160,160,0.6)', '', 1, [1, 3]);
    if (R.wickLo !== undefined) hline(R.wickLo, 'rgba(41,98,255,0.5)', 'wick (not used)', 1, [2, 3]);
    if (R.wickHi !== undefined) hline(R.wickHi, 'rgba(41,98,255,0.5)', 'wick (not used)', 1, [2, 3]);
    g.textAlign = 'left';
    g.fillStyle = '#2962ff';
    g.fillText('BSL ▲', x0 + 4, yOf(lv.hi) - 8);
    g.fillText('SSL ▼', x0 + 4, yOf(lv.lo) + 9);

    // Consolidation + deviations (the "predictor").
    if (L.devs && res.cons) {
      const c = res.cons;
      const cx0 = xAt(c.i0);
      const cx1 = tr.tsToX(bars[c.i1].t + tf);
      g.fillStyle = 'rgba(41,98,255,0.4)'; // #2962ff at 60 % transparency (Pack 9 §2.1)
      g.fillRect(cx0, yOf(c.hi), cx1 - cx0, yOf(c.lo) - yOf(c.hi));
      g.strokeStyle = '#2962ff';
      g.lineWidth = 1;
      g.strokeRect(cx0, yOf(c.hi), cx1 - cx0, yOf(c.lo) - yOf(c.hi));
      g.textAlign = 'left';
      g.fillStyle = '#2962ff';
      g.fillText(`consolidation ${fmtP(c.hi)} / ${fmtP(c.lo)}`, cx0 + 2, yOf(c.hi) - 8);
      for (const d of c.devs) {
        const star = !!d.conf;
        // Thin blue line extended right; a confluence (★) is drawn thicker (Pack 9 §2.1).
        hline(d.p, '#2962ff', `${c.dir === -1 ? '−' : '+'}${d.n} SD ${fmtP(d.p)}${star ? ` ★ ${d.conf}` : ''}`, star ? 2 : 1, [], cx1);
      }
    }
    // FVGs + consequent encroachment (open ones to the right, balanced ones faded and short).
    if (L.fvg) {
      // Text only on the 3 open gaps nearest the price (the rest are drawn without labels).
      const px = bars[bars.length - 1].c;
      const labelled = new Set(res.fvgs.filter((x) => !x.balanced).sort((a, b) => Math.abs(a.ce - px) - Math.abs(b.ce - px)).slice(0, 3));
      for (const f of res.fvgs.filter((x) => !x.balanced).slice(-8).concat(res.fvgs.filter((x) => x.balanced).slice(-4))) {
        const fx0 = xAt(f.i);
        const fx1 = f.balanced ? Math.min(xR, xAt(f.i + 6)) : xR;
        g.fillStyle = f.balanced ? 'rgba(41,98,255,0.07)' : 'rgba(41,98,255,0.5)'; // #2962ff at 50 % (Pack 9 §2.6)
        g.fillRect(fx0, yOf(f.top), fx1 - fx0, yOf(f.bot) - yOf(f.top));
        g.strokeStyle = f.balanced ? 'rgba(41,98,255,0.3)' : '#2962ff';
        g.setLineDash([3, 3]);
        g.beginPath();
        g.moveTo(fx0, yOf(f.ce));
        g.lineTo(fx1, yOf(f.ce));
        g.stroke();
        g.setLineDash([]);
        if (!f.balanced && labelled.has(f)) {
          g.textAlign = 'left';
          g.fillStyle = '#5b8cff';
          g.fillText(`${f.dir === -1 ? 'sell-side' : 'buy-side'} imbalance · CE ${fmtP(f.ce)}`, fx0 + 2, yOf(Math.max(f.top, f.bot)) - 7);
        }
      }
    }
    // Order blocks + mean threshold.
    if (L.obs) {
      for (const ob of res.obs) {
        const ox0 = xAt(ob.i0);
        const failed = ob.status === 'failed';
        const col = failed ? '150,150,150' : ob.kind === 'bear' ? '242,54,69' : '38,166,154';
        g.fillStyle = `rgba(${col},${failed ? 0.08 : 0.2})`;
        g.fillRect(ox0, yOf(ob.top), xR - ox0, yOf(ob.bot) - yOf(ob.top));
        g.strokeStyle = `rgb(${col})`;
        g.lineWidth = ob.star ? 2 : 1;
        g.strokeRect(ox0, yOf(ob.top), xR - ox0, yOf(ob.bot) - yOf(ob.top));
        g.setLineDash([6, 3]);
        g.beginPath();
        g.moveTo(ox0, yOf(ob.mt));
        g.lineTo(xR, yOf(ob.mt));
        g.stroke();
        g.setLineDash([]);
        g.lineWidth = 1;
        g.textAlign = 'left';
        g.fillStyle = `rgb(${col})`;
        g.fillText(`${ob.kind === 'bear' ? 'Bearish' : 'Bullish'} OB · MT ${fmtP(ob.mt)} · ${ob.status}${ob.star ? ' ★ at CE' : ''}`, ox0 + 2, yOf(ob.kind === 'bear' ? ob.top : ob.bot) + (ob.kind === 'bear' ? -8 : 9));
      }
    }
    // Internal range liquidity ($) and equal highs / lows.
    if (L.liq) {
      g.textAlign = 'center';
      for (const q of res.liq) {
        if (q.swept) continue;
        const lx0 = xAt(q.i);
        const lx1 = Math.min(xR, xAt(q.i + 8));
        g.strokeStyle = q.eq ? '#f2b705' : 'rgba(200,200,200,0.6)';
        g.setLineDash([2, 3]);
        g.beginPath();
        g.moveTo(lx0, yOf(q.p));
        g.lineTo(lx1, yOf(q.p));
        g.stroke();
        g.setLineDash([]);
        g.fillStyle = q.eq ? '#f2b705' : '#c8c8c8';
        g.fillText(q.eq ? (q.kind === 'high' ? 'EQH $' : 'EQL $') : '$', (lx0 + lx1) / 2, yOf(q.p) + (q.kind === 'high' ? -7 : 8));
      }
    }
    // 9:00 a.m. New York lines and the 9 AM turn.
    if (L.nine) {
      const pb = tr.priceBottom;
      for (const i of res.nineBars.slice(-40)) {
        const x = tr.tsToX(bars[i].t + tf / 2);
        if (x < 0 || x > xR) continue;
        g.strokeStyle = 'rgba(242,183,5,0.25)';
        g.beginPath();
        g.moveTo(x, top);
        g.lineTo(x, pb);
        g.stroke();
      }
      const t9 = res.nineTurn;
      if (t9) {
        const x = tr.tsToX(bars[t9.i].t + tf / 2);
        const p = t9.kind === 'high' ? bars[t9.i].h : bars[t9.i].l;
        g.fillStyle = '#f2b705';
        g.textAlign = 'center';
        g.fillText(`9 AM turn ${t9.kind === 'high' ? '▼' : '▲'}`, x, yOf(p) + (t9.kind === 'high' ? -10 : 11));
      }
    }
    // SELL / BUY programs with entry, stop and target.
    if (L.programs) {
      for (const s of res.signals.slice(-6)) {
        const sx0 = xAt(s.i);
        const sx1 = s.exitI !== undefined ? Math.min(xR, tr.tsToX(bars[s.exitI].t + tf)) : xR;
        if (sx1 < 0 || sx0 > xR) continue;
        const seg = (p: number, color: string, text: string, w: number, dash: number[] = []) => {
          if (dirFlipped('drt-predictor')) return;
          g.strokeStyle = color;
          g.lineWidth = w;
          g.setLineDash(dash);
          g.beginPath();
          g.moveTo(sx0, yOf(p));
          g.lineTo(sx1, yOf(p));
          g.stroke();
          g.setLineDash([]);
          g.lineWidth = 1;
          g.textAlign = 'left';
          g.fillStyle = color;
          g.fillText(text, sx0 + 3, yOf(p) + 8);
        };
        const risk = Math.abs(s.entry - s.stop);
        seg(s.stop, '#ef5350', `SL ${fmtP(s.stop)}`, 1, [2, 3]);
        seg(s.target, '#26a69a', `TP ${fmtP(s.target)} (${(Math.abs(s.target - s.entry) / risk).toFixed(1)}R)`, 1, [2, 3]);
        seg(s.entry, s.dir === 1 ? '#26a69a' : '#ef5350', `ENTRY ${fmtP(s.entry)}`, 2);
        const res2 = s.how === 'open' ? 'open' : s.how === 'target' ? `TP hit ${(s.r ?? 0).toFixed(2)}R` : s.how === 'stop' ? 'SL hit −1R' : `closed ${(s.r ?? 0).toFixed(2)}R`;
        const lab = `${s.dir === 1 ? 'BUY' : 'SELL'} PROGRAM${s.at9 ? ' · 9 AM' : ''} · ${res2}`;
        g.font = 'bold 10px system-ui, sans-serif';
        const w = g.measureText(lab).width + 8;
        const ly = yOf(s.dir === 1 ? bars[s.i].l : bars[s.i].h) + (s.dir === 1 ? 14 : -14);
        g.fillStyle = s.dir === 1 ? 'rgba(38,166,154,0.9)' : 'rgba(239,83,80,0.9)';
        g.fillRect(sx0 - 2, ly - 7, w, 14);
        g.fillStyle = '#fff';
        g.fillText(lab, sx0 + 2, ly);
        g.font = '10px system-ui, sans-serif';
      }
    }
    // Dashboard chip.
    const ob = res.obs.find((o) => (o.kind === 'bear' && res.zone?.zone === 'extreme premium') || (o.kind === 'bull' && res.zone?.zone === 'extreme discount'));
    const conf = res.cons?.devs.filter((d) => d.conf).map((d) => `${res.cons!.dir === -1 ? '−' : '+'}${d.n} SD ★ ${d.conf}`).join(', ');
    const chip = `DRT Predictor · ${zoneTxt(res)}${ob ? ` · ${ob.kind === 'bear' ? 'bearish' : 'bullish'} OB ${ob.status}` : ''}${conf ? ` · ${conf}` : ''}${res.nineTurn ? ' · 9 AM turn' : ''}`;
    g.font = '11px system-ui, sans-serif';
    g.textAlign = 'left';
    const cw = g.measureText(chip).width + 10;
    const cy = Math.min(tr.priceBottom - 20, yOf(lv.lo) + 14);
    g.fillStyle = 'rgba(14,10,9,0.88)';
    g.fillRect(Math.max(8, x0 + 2), cy, cw, 16);
    const z = res.zone?.zone;
    g.fillStyle = z === 'extreme premium' ? '#ef5350' : z === 'extreme discount' ? '#26a69a' : '#e0d6c8';
    g.fillText(chip, Math.max(8, x0 + 2) + 5, cy + 8);
    g.restore();
  };

  // ── Scanner ──
  interface Row {
    info: SymbolInfo;
    res?: PredResult;
    st?: PredStatus;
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
  // "Show" display filter (rules passed so far; remembered).
  let show = validShow(DRT_PRED_SCAN_SHOW, loadShow('drt-pred'));

  const cell = (r: Row): string => {
    if (r.err) return `<span class="dp-muted">${esc(r.err)}</span>`;
    const res = r.res;
    const s = r.st;
    if (!res || !s) return '<span class="dp-muted">…</span>';
    const z = res.zone ? `<div class="dp-muted">${esc(zoneTxt(res))}</div>` : '';
    const price = r.price;
    const near = res.cons && price !== undefined ? [...res.cons.devs].sort((a, b) => Math.abs(a.p - price) - Math.abs(b.p - price))[0] : undefined;
    const dev = near ? `<div class="dp-muted">nearest ${res.cons!.dir === -1 ? '−' : '+'}${near.n} SD ${fmtP(near.p)}${near.conf ? ` ★ ${esc(near.conf)}` : ''}</div>` : '';
    const nine = res.nineTurn ? '<div class="dp-nine">9 AM turn</div>' : '';
    if ((s.kind === 'trade' || s.kind === 'signal') && s.signal) {
      const g = s.signal;
      const side = g.dir === 1 ? 'BUY' : 'SELL';
      const cls = g.dir === 1 ? 'dp-buy' : 'dp-sell';
      const rr = Math.abs(g.target - g.entry) / Math.abs(g.entry - g.stop);
      const lv = `entry ${fmtP(g.entry)} · SL ${fmtP(g.stop)} · TP ${fmtP(g.target)} · ${rr.toFixed(1)}R`;
      const head = s.kind === 'trade' ? `<b class="${cls}">${side} PROGRAM · in trade</b> · ${s.barsAgo} bars` : `<b class="${cls}">${side} PROGRAM</b> · ${s.barsAgo} bars ago · ${g.how === 'target' ? 'TP hit' : g.how === 'stop' ? 'SL hit' : g.how === 'time' ? 'closed' : 'open'}`;
      return `${head}${g.at9 ? ' · 9 AM' : ''}<div>${lv}</div>${z}${dev}${nine}`;
    }
    if (s.kind === 'watch' && s.ob) return `<b class="dp-watch">at ${s.ob.kind === 'bear' ? 'bearish' : 'bullish'} OB · ${s.ob.status}</b> · MT ${fmtP(s.ob.mt)}${s.ob.star ? ' ★ at CE' : ''}${z}${dev}${nine}`;
    return `<span class="dp-muted">—</span>${z}${dev}${nine}`;
  };

  const render = () => {
    const rank = (r: Row) => RANK[r.st?.kind ?? 'none'];
    const sorted = [...rows].sort((a, b) => rank(a) - rank(b) || (a.st?.barsAgo ?? 1e9) - (b.st?.barsAgo ?? 1e9));
    const shown = show !== 'all' ? sorted.filter((r) => r.st && r.res && showsRow(DRT_PRED_SCAN_SHOW, show, { res: r.res, st: r.st })) : S.showAll ? sorted : sorted.filter((r) => r.st && r.st.kind !== 'none');
    const counts = { trade: 0, signal: 0, watch: 0 };
    for (const r of rows) if (r.st && r.st.kind !== 'none') counts[r.st.kind]++;
    for (const body of bodies) {
      body.innerHTML = `<div class="dp-win">
        <div class="dp-bar">
          <b>${esc(kind || kindNow())}</b>
          <select data-dp="tf">${TFS.map(([v, l]) => `<option value="${v}"${v === S.tf ? ' selected' : ''}>${l}</option>`).join('')}</select>
          <select data-dp="pivot">${[5, 10, 20].map((v) => `<option value="${v}"${v === S.pivot ? ' selected' : ''}>Swing ${v}</option>`).join('')}</select>
          <select data-dp="target"><option value="50"${S.target === '50' ? ' selected' : ''}>TP 50 DRT</option><option value="25"${S.target === '25' ? ' selected' : ''}>TP 25 / 75 DRT</option><option value="range"${S.target === 'range' ? ' selected' : ''}>TP range extreme</option></select>
          <label class="dp-chk"><input type="checkbox" data-dp="nine"${S.require9am ? ' checked' : ''}> 9 AM only</label>
          <select data-dp="max">${[30, 80, 150, 400].map((n) => `<option value="${n}"${n === S.max ? ' selected' : ''}>${n === 400 ? 'All' : `Top ${n}`}</option>`).join('')}</select>
          ${running ? '<button data-dp="stop">■ Stop</button>' : '<button data-dp="scan" class="dp-go">Scan</button>'}
          ${showSelectHtml('dp', DRT_PRED_SCAN_SHOW, show)}
          <label class="dp-chk"><input type="checkbox" data-dp="all"${S.showAll ? ' checked' : ''}> All</label>
        </div>
        <div class="dp-bar dp-layers">Chart: ${LAYERS.map(([k, l]) => `<label class="dp-chk"><input type="checkbox" data-dp="layer" data-layer="${k}"${S.layers[k] ? ' checked' : ''}> ${l}</label>`).join('')}</div>
        <div class="dp-sum">${esc(progress)}${rows.length && !running ? ` · ${counts.trade} in trade · ${counts.signal} recent programs · ${counts.watch} at an OB in an extreme zone` : ''}</div>
        ${perfPanelSettingsHtml('drt-predictor')}
        <div class="dp-note">Dealing range from the last major swings (stop runs anchored to equal lows / highs), 25 / 50 / 75 DRT, consolidation deviations with ★ confluence, OB mean threshold, FVG CE, 9:00 a.m. New York. Programs: extreme zone → OB → MT touched with no body close through it → confirmation close. Drawn as taught. Programs backtested (84 markets, newest 30 % unseen, after costs): 4h default −0.02R per trade (best version, TP at the range extreme, +0.06R, not significant), 1h −0.15R, 15m −0.41R, 5m −0.67R; forex (the lesson's market) loses on every timeframe and the 9 AM filter does not help. Unproven — use the levels for reading price, paper trade the programs.</div>
        <table class="dp-table"><thead><tr><th>Asset</th><th>Price</th><th>DRT Predictor ${esc(tfLabel(S.tf))}</th><th></th></tr></thead><tbody>
        ${
          shown.length
            ? shown
                .map((r) => `<tr><td><b>${esc(r.info.symbol)}</b>${r.info.name ? `<div class="dp-muted">${esc(r.info.name)}</div>` : ''}</td><td>${fmtP(r.price)}</td><td>${cell(r)}</td><td><button data-dp="view" data-sym="${esc(r.info.symbol)}" title="Open the chart with the DRT Predictor drawn">📈</button></td></tr>`)
                .join('')
            : `<tr><td colspan="4" class="dp-muted">${rows.length ? (show !== 'all' ? 'No asset matches — pick another “Show” filter.' : 'Nothing in play.') : 'Press Scan.'}</td></tr>`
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
            r.res = runDrtPredictor(bars, paramsOf(settings));
            r.st = predictorStatus(r.res, bars.length, 10);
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
      progress = ac.signal.aborted ? `Stopped ${done}/${rows.length}` : `${rows.length} assets · swing ${settings.pivot} · TP ${settings.target === 'range' ? 'range extreme' : `${settings.target} DRT`}${settings.require9am ? ' · 9 AM only' : ''}`;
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
    const act = t.closest<HTMLElement>('[data-dp]')?.dataset.dp;
    if (e.type === 'change') {
      const v = (t as HTMLSelectElement).value;
      const chk = (t as HTMLInputElement).checked;
      if (act === 'tf') S.tf = Number(v);
      else if (act === 'max') S.max = Number(v);
      else if (act === 'pivot') S.pivot = Number(v) || 10;
      else if (act === 'target') S.target = v === '25' ? '25' : v === 'range' ? 'range' : '50';
      else if (act === 'nine') S.require9am = chk;
      else if (act === 'all') S.showAll = chk;
      else if (act === 'show') {
        show = validShow(DRT_PRED_SCAN_SHOW, v);
        saveShow('drt-pred', show);
        render();
        return;
      } else if (act === 'layer') {
        const k = (t as HTMLInputElement).dataset.layer as Layer;
        S.layers[k] = chk;
      } else return;
      if (act !== 'max' && act !== 'all' && act !== 'tf' && act !== 'layer') rows = [];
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
      const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<DrtPredSettings>;
      Object.assign(S, DRT_PRED_DEFAULTS, v, { layers: { ...DRT_PRED_DEFAULTS.layers, ...(v.layers ?? {}) } });
    } catch {
      /* keep the current settings */
    }
    cache = undefined;
    rows = [];
    app.dirty = true;
    render();
  });

  if (!document.getElementById('dp-style')) {
    const st = document.createElement('style');
    st.id = 'dp-style';
    st.textContent = `
.dp-win{display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.dp-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.dp-layers{font-size:11px;color:var(--muted,#a8957d)}
.dp-go{background:var(--accent2,#d32f2f);color:#fff;border:0;border-radius:4px;padding:3px 10px;font-weight:600;cursor:pointer}
.dp-chk{display:flex;gap:4px;align-items:center}
.dp-sum,.dp-note{color:var(--muted,#a8957d)}
.dp-note{font-size:11px}
.dp-table{width:100%;border-collapse:collapse}
.dp-table th{text-align:left;color:var(--muted,#a8957d);font-weight:500;border-bottom:1px solid var(--border,#3a2a20);padding:3px 6px}
.dp-table td{border-bottom:1px solid #2c1d14;padding:4px 6px;vertical-align:top}
.dp-table td:last-child{width:1%}
.dp-table button{cursor:pointer;padding:2px 6px}
.dp-buy{color:#26a69a}.dp-sell{color:#ef5350}.dp-watch{color:#54aaee}.dp-nine{color:#f2b705;font-size:11px}.dp-muted{color:var(--muted,#a8957d);font-size:11px}
.dp-on{outline:1px solid var(--accent,#f2b705)}`;
    document.head.append(st);
  }

  document.dispatchEvent(
    new CustomEvent('trademax:mini-register', {
      detail: {
        key: 'drt-pred-scan',
        title: '🔮 DRT Predictor scan',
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

  // Ribbon: into the existing "DRT" group; its own group if that is missing.
  let onBtn: HTMLButtonElement | null = null;
  const setEnabled = (on: boolean) => {
    S.enabled = on;
    onBtn?.classList.toggle('dp-on', on);
    if (onBtn) onBtn.title = `DRT Predictor on chart: ${on ? 'ON' : 'off'} — dealing range, 25/50/75 DRT, zones, consolidation deviations, OB mean threshold, FVG CE, liquidity, 9 AM, programs (layers in Predictor scan)`;
    save();
    app.dirty = true;
  };
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (pane) {
    const btns =
      '<button class="rbig" id="drtPredChartBtn"><span>🔮</span>DRT Predictor</button>' +
      '<button class="rbig" id="drtPredScanBtn" title="Scan every asset for DRT Predictor setups"><span>🧭</span>Predictor scan</button>';
    const drtGroup = Array.from(pane.querySelectorAll<HTMLElement>('.rgroup')).find((g) => g.querySelector('.rcap')?.textContent?.trim() === 'DRT');
    const row = drtGroup?.querySelector<HTMLElement>('.rrow');
    let host: HTMLElement;
    if (row) {
      row.insertAdjacentHTML('beforeend', btns);
      host = row;
    } else {
      const group = document.createElement('div');
      group.className = 'rgroup';
      group.innerHTML = `<div class="rrow">${btns}</div><div class="rcap">DRT Predictor</div>`;
      pane.append(group);
      host = group;
    }
    onBtn = host.querySelector<HTMLButtonElement>('#drtPredChartBtn');
    onBtn?.addEventListener('click', () => setEnabled(!S.enabled));
    // Right-click: the settings (swing, target, 9 AM, chart layers — trademax.drtPredictor.v1) live in the Predictor window.
    if (onBtn) onBtn.title = 'DRT Predictor on the chart (right-click: settings)';
    onBtn?.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'drt-pred-scan' } }));
    });
    host.querySelector('#drtPredScanBtn')?.addEventListener('click', () => document.dispatchEvent(new CustomEvent('trademax:mini-open', { detail: { key: 'drt-pred-scan' } })));
  }
  setEnabled(S.enabled);
  // Performance panel over every program signal on this chart (shared; × hides it, the title folds it).
  registerPerfPanel('drt-predictor', { label: 'DRT Predictor', defPos: 'Bottom Right', redraw: () => (app.dirty = true) });
  const prevP = chart.overlay;
  chart.overlay = (g, tr) => {
    prevP?.(g, tr);
    const c = S.enabled && !tr.priceBased ? state() : undefined;
    if (!c) return;
    const closed = c.res.signals.filter((s) => s.how !== 'open' && s.r !== undefined);
    drawPerfPanel(g, tr, 'drt-predictor', 'DRT PREDICTOR', perfStats(closed.map((s) => ({ dir: s.dir, r: s.r }))), { dir: { bars: app.fp?.bars, t: c.bars, trades: () => c.res.signals.map((x) => dirTrade(x.dir, x.i, x.entry, x.stop, x.target, x.exitI, x.how === 'time')) }, visible: () => S.enabled });
  };
  registerChartLayer('drt-predictor', { label: 'DRT Predictor', isOn: () => S.enabled, off: () => setEnabled(false) });
  // The 📍 On chart H / L toggle (DRT on chart, HH/LL and Predictor plot on the chart's H / L labels).
  mountDrtAnchorButton(app);
}
