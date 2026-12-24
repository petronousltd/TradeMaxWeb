/**
 * Quantum Flow Scanner on the chart — Indicators & Strategies → Flow & Reversal. Draws src/indicators/qfScanner.ts (the
 * user's Pine script): midline and ATR bands, trend colour, ▲ ▼ detections with their strength, and the record of the
 * fixed stop / target in the shared performance panel. Alerts go to the Signals & Trades log when a live bar closes.
 *
 * Usage (main.ts): mountQfScanner({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { QF_DEFAULTS, type QfParams, type QfResult, type QfTrade, runQfScanner } from '../indicators/qfScanner';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, closedBars, drawNotice, inPlot, liveBarGate, type ToolGroups } from './chartTool';
import { dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';
import { marketKey } from './sourceCandles';

const ID = 'qf-scanner';
const MIN = 60_000;
export type QfUi = QfParams & { enabled: boolean; bull: string; bear: string } & Record<'showMid' | 'showUpper' | 'showLower' | 'showFill' | 'showBg' | 'markers' | 'pct' | 'alerts', boolean>;
export const QF_UI: QfUi = { ...QF_DEFAULTS, enabled: false, bull: '#00897b', bear: '#ff9800', showMid: true, showUpper: true, showLower: true, showFill: true, showBg: true, markers: true, pct: true, alerts: true };
export const QF_GROUPS: ToolGroups<QfUi> = [
  ['Trend', [{ k: 'fast', label: 'Fast EMA', num: [1, 200, 1] }, { k: 'slow', label: 'Slow EMA', num: [1, 500, 1] }, { k: 'pattern', label: 'Range length', num: [5, 50, 1] }, { k: 'htf', label: 'Higher timeframe', options: [[0, 'Auto'], [5 * MIN, '5m'], [15 * MIN, '15m'], [30 * MIN, '30m'], [60 * MIN, '1h'], [240 * MIN, '4h'], [1440 * MIN, '1D']] }]],
  ['Bands', [{ k: 'atrLen', label: 'ATR length', num: [1, 200, 1] }, { k: 'dist', label: 'Distance (× ATR)', num: [1, 10, 0.1] }, { k: 'cluster', label: 'Cluster size', num: [1, 15, 1] }]],
  ['Record and alerts', [{ k: 'sl', label: 'Stop', num: [0.00001, 1e6, 'any'] }, { k: 'tp', label: 'Target', num: [0.00001, 1e6, 'any'] }, { k: 'unit', label: 'in', options: [['points', 'price points'], ['atr', '× ATR']] }, { k: 'alerts', label: 'Alert on detections', type: 'check' }]],
  ['Show', [{ k: 'showMid', label: 'Midline', type: 'check' }, { k: 'showUpper', label: 'Upper band', type: 'check' }, { k: 'showLower', label: 'Lower band', type: 'check' }, { k: 'showFill', label: 'Channel fill', type: 'check' }, { k: 'showBg', label: 'Background colour', type: 'check' }, { k: 'markers', label: 'Markers', type: 'check' }, { k: 'pct', label: 'Strength %', type: 'check' }, { k: 'bull', label: 'Bull', type: 'color' }, { k: 'bear', label: 'Bear', type: 'color' }]],
];
export const qfAlertText = (t: QfTrade, sym: string, f: (v: number) => string): string =>
  `Quantum Flow Scanner · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP ${f(t.target)} · strength ${Math.round(t.strength)}%`;

export function mountQfScanner(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<QfUi>({
    app, id: ID, name: 'Quantum Flow Scanner', icon: '🌊', defaults: QF_UI, groups: QF_GROUPS, perf: true,
    tip: 'EMA cross detections with a strength score, ATR bands and a fixed stop / target record.',
    note: 'A detection is the fast EMA crossing the slow one with the close on the same side of the midline. Strength (25–92 %) is a score made from eight factors, not a chance of winning. The record follows every detection to the stop or target below; the defaults of 10 and 20 price points suit gold, so change them or pick × ATR on other markets. Results have no spread or commission in them. Closed bars only; nothing is traded, not advice.',
  });
  let cache: { key: string; bars: readonly Bar[]; res: QfResult } | undefined;
  const newBar = liveBarGate(app);
  let fmtP = String as (v: number) => string;
  const state = () => {
    const cb = closedBars(app);
    if (!cb) return undefined;
    const { fast, slow, pattern, atrLen, dist, cluster, htf, sl, tp, unit } = S;
    const p: QfParams = { fast, slow, pattern, atrLen, dist, cluster, htf, sl, tp, unit };
    const key = `${JSON.stringify(p)}|${cb.key}`;
    if (cache?.key !== key) {
      const bars = cb.bars();
      cache = { key, bars, res: runQfScanner(bars, p, app.cfg.timeframeMs || MIN) };
      const t = cache.res.trades[cache.res.trades.length - 1];
      if (newBar(marketKey(app), bars[bars.length - 1].t) && S.alerts && t?.i === bars.length - 1)
        app.pushEvent({ ts: Date.now(), level: 'signal', text: qfAlertText(t, app.feed?.symbol ?? '', fmtP) + dirSuffix(dirOf(ID), t) });
    }
    return cache;
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cs = state();
    if (!cs) return;
    const { bars, res } = cs;
    inPlot(g, tr, () => draw(g, tr, bars, res));
    const done = res.trades.length ? res.trades.reduce((a, t) => a + t.strength, 0) / res.trades.length : 0;
    drawPerfPanel(g, tr, ID, 'QUANTUM FLOW', perfOf(res, () => res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.target, t.exitI)) },
      extra: [['DETECTIONS', String(res.trades.length)], ['AVG STRENGTH', `${Math.round(done)}%`]],
      visible: () => S.enabled,
    });
    // A stop far from the usual bar size gives a record that says little.
    const a = res.atr[bars.length - 1];
    if (S.unit === 'points' && a > 0 && (S.sl > a * 20 || S.sl < a * 0.1)) drawNotice(g, tr, ID, `Quantum Flow: stop ${S.sl} does not fit this market (ATR ${fmtP(a)})`);
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: readonly Bar[], res: QfResult) => {
    const bw = tr.barW ?? 8;
    const top = tr.priceTop ?? 0;
    const i0 = Math.max(0, Math.floor(tr.first) - 1), i1 = Math.min(bars.length - 1, Math.ceil(tr.last) + 1);
    const X = (i: number) => tr.tsToX(bars[i].t) + bw / 2;
    // One background and channel piece per stretch of the same trend.
    for (let a = i0; a <= i1; ) {
      let z = a;
      while (z < i1 && res.up[z + 1] === res.up[a]) z++;
      const col = res.up[a] ? S.bull : S.bear;
      const x0 = X(a) - bw / 2, x1 = X(z) + bw / 2;
      if (S.showBg) {
        g.fillStyle = alpha(col, 0.08);
        g.fillRect(x0, top, x1 - x0, tr.priceBottom - top);
      }
      if (S.showFill && S.showUpper && S.showLower) {
        const end = Math.min(i1, z + 1);
        g.fillStyle = alpha(col, 0.1);
        g.beginPath();
        let any = false;
        for (let i = a; i <= end; i++) if (Number.isFinite(res.upper[i])) (any ? g.lineTo(X(i), tr.pToY(res.upper[i])) : g.moveTo(X(i), tr.pToY(res.upper[i])), (any = true));
        for (let i = end; i >= a; i--) if (Number.isFinite(res.lower[i])) g.lineTo(X(i), tr.pToY(res.lower[i]));
        g.closePath();
        if (any) g.fill();
      }
      a = z + 1;
    }
    const curve = (v: number[], col: string) => {
      g.strokeStyle = col;
      g.lineWidth = 1;
      g.beginPath();
      let on = false;
      for (let i = i0; i <= i1; i++) {
        if (!Number.isFinite(v[i])) continue;
        if (on) g.lineTo(X(i), tr.pToY(v[i]));
        else g.moveTo(X(i), tr.pToY(v[i]));
        on = true;
      }
      g.stroke();
    };
    if (S.showMid) curve(res.mid, '#9e9e9e');
    if (S.showUpper) curve(res.upper, alpha(S.bull, 0.6));
    if (S.showLower) curve(res.lower, alpha(S.bear, 0.6));
    g.font = '600 10px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (const t of res.trades) {
      if (t.i < i0 || t.i > i1) continue;
      const x = X(t.i), d = t.dir;
      const y = tr.pToY(d === 1 ? bars[t.i].l : bars[t.i].h) + d * 10;
      g.fillStyle = d === 1 ? S.bull : S.bear;
      if (S.markers) {
        g.beginPath();
        g.moveTo(x, y - d * 5);
        g.lineTo(x + 6, y + d * 5);
        g.lineTo(x - 6, y + d * 5);
        g.closePath();
        g.fill();
      }
      if (S.pct) {
        const txt = `${Math.round(t.strength)}%`;
        const w = g.measureText(txt).width + 8;
        g.fillRect(x - w / 2, y + d * 16 - 7, w, 14);
        g.fillStyle = '#ffffff';
        g.fillText(txt, x, y + d * 16 + 0.5);
      }
    }
  };
}
