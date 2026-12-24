/**
 * Precision Pulse on the chart — Indicators & Strategies → Reversal & momentum. Draws src/indicators/precisionPulse.ts (the user's Pine script).
 *
 * Usage (main.ts): mountPrecisionPulse({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Trade } from '../indicators/barTools';
import { PP_DEFAULTS, type PpParams, type PpResult, runPrecisionPulse } from '../indicators/precisionPulse';
import { dirSuffix } from '../notify/dirAlert';
import { dirFlipped, dirOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';
import type { ChartView } from './chart';
import { bracket, chartTool, drawNotice, drawTable, inPlot, pick, ribbon, tag, toBar, toolCache, type ToolGroups, tradePanel, tradeText, viewOf } from './chartTool';

const ID = 'precision-pulse';
export type PpUi = PpParams & { enabled: boolean; src: VolumeSource; custom: string; lines: boolean; table: boolean; alerts: boolean; cBull: string; cBear: string; cFlat: string };
export const PP_UI: PpUi = { ...PP_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', lines: true, table: true, alerts: true, cBull: '#00c3a0', cBear: '#ff5d5d', cFlat: '#9598a1' };
export const PP_GROUPS: ToolGroups<PpUi> = [
  ['Trend and momentum', [{ k: 'hma', label: 'Hull length', num: [5, 500, 1] }, { k: 'rsi', label: 'RSI length', num: [2, 200, 1] }, { k: 'long', label: 'Long above', num: [1, 99, 1] }, { k: 'short', label: 'Short below', num: [1, 99, 1] }]],
  ['Filters', [{ k: 'useVol', label: 'Require volume', type: 'check' }, { k: 'vol', label: 'Volume average', num: [2, 500, 1] }, { k: 'rel', label: 'Min × average', num: [0.1, 50, 0.1] }, { k: 'atr', label: 'ATR length', num: [2, 200, 1] }, { k: 'move', label: 'Min bar range (× ATR)', num: [0, 20, 0.05] }, { k: 'cool', label: 'Cooldown bars', num: [0, 1000, 1] }]],
  ['Volume data', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Record', [{ k: 'sl', label: 'Stop (× ATR)', num: [0.1, 50, 0.1] }, { k: 'rr', label: 'Target (R)', num: [0.1, 50, 0.1] }]],
  ['Show and alerts', [{ k: 'alerts', label: 'Alerts', type: 'check' }, { k: 'lines', label: 'Newest trade lines', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cFlat', label: 'Neutral', type: 'color' }]],
];
export const ppAlertText = (t: Trade, sym: string, f: (v: number) => string): string => tradeText('Precision Pulse', t, sym, f, 'trend, momentum and volume agree');

export function mountPrecisionPulse(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<PpUi>({
    app, id: ID, name: 'Precision Pulse', icon: '💓', defaults: PP_UI, groups: PP_GROUPS, perf: true,
    tip: 'BUY / SELL when trend, momentum, volume and bar size agree.',
    note: 'A signal needs all four: the Hull average rising or falling, RSI on that side, enough volume, and a bar that is not too small. Then a cooldown. Your script has no exits: the record uses the stop and target below, or the next opposite signal. No spread or commission in it. Closed bars only; nothing is traded, not advice.',
  });
  const volume = chartVolume(app);
  const run = toolCache<PpResult>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const vb = volume(S.useVol || S.table ? S.src : 'chart', S.custom);
    if (S.useVol && vb?.note) drawNotice(g, tr, ID, `Precision Pulse: ${vb.note}`);
    if (!vb?.bars.length) return;
    const p = pick<PpParams>(S, PP_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.map(toBar), (b) => runPrecisionPulse(b, p), (r, _, li) => {
      const sym = app.feed?.symbol ?? '';
      const t = r.trades[r.trades.length - 1];
      if (S.alerts && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: ppAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
    });
    const li = bars.length - 1;
    const col = (d: number) => (d === 1 ? S.cBull : d === -1 ? S.cBear : S.cFlat);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      ribbon(g, tr, w, res.line, res.line, (i) => (res.score[i] >= 3 ? col(res.slope[i]) : S.cFlat), 0, 2, 0);
      for (const t of res.trades) if (w.inView(t.i)) tag(g, w.X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, t.dir === 1 ? 'BUY' : 'SELL', col(t.dir));
      const last = res.trades[res.trades.length - 1];
      if (last && S.lines && !dirFlipped(ID)) bracket(g, tr, w, last, li, S.cBull, S.cBear);
    });
    if (S.table) {
      const d = res.slope[li], r = res.rsi[li];
      drawTable(g, tr, ID, 'PRECISION PULSE', [
        ['Trend', d === 1 ? 'Up' : d === -1 ? 'Down' : 'Flat', col(d)],
        ['Momentum (RSI)', r.toFixed(1), r > S.long ? S.cBull : r < S.short ? S.cBear : S.cFlat],
        ['Volume', `${res.relVol[li].toFixed(2)}x`, res.relVol[li] >= S.rel ? S.cBull : S.cFlat],
        ['Bar size', res.clear[li] ? 'Clear' : 'Too small', res.clear[li] ? S.cBull : S.cFlat],
      ]);
    }
    tradePanel(g, tr, app, ID, 'PRECISION PULSE', res, bars, res.trades, () => S.enabled);
  };
}
