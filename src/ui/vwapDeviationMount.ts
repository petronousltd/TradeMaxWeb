/**
 * VWAP Deviation on the chart — Indicators & Strategies → Flow & Reversal. Draws src/indicators/vwapDeviation.ts (the
 * user's Pine script): the New York session VWAP, its opening range and BUY / SELL at a set distance from the VWAP.
 *
 * Usage (main.ts): mountVwapDeviation({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { runVwapDeviation, VDEV_DEFAULTS, type VdevParams, type VdevResult, type VdevTrade } from '../indicators/vwapDeviation';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartView } from './chart';
import { chartTool, curve, drawNotice, drawTable, inPlot, pick, tag, toBar, toolCache, type ToolGroups, viewOf } from './chartTool';
import { dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'vwap-deviation';
export type VdevUi = VdevParams & { enabled: boolean; range: boolean; table: boolean; alerts: boolean; src: VolumeSource; custom: string; cVwap: string; cHi: string; cLo: string; cBuy: string; cSell: string };
export const VDEV_UI: VdevUi = { ...VDEV_DEFAULTS, enabled: false, range: true, table: true, alerts: true, src: 'auto', custom: 'binance:XAUUSDT', cVwap: '#2962ff', cHi: '#00bcd4', cLo: '#ff6d00', cBuy: '#00e676', cSell: '#ff1744' };
export const VDEV_GROUPS: ToolGroups<VdevUi> = [
  ['Signal', [{ k: 'dev', label: 'Deviation %', num: [0.01, 100, 'any'] }, { k: 'mins', label: 'Opening range (minutes)', num: [1, 390, 1] }, { k: 'alerts', label: 'Alerts', type: 'check' }]],
  ['Record', [{ k: 'sl', label: 'Stop (× distance to the VWAP)', num: [0.1, 20, 0.1] }]],
  ['Volume data', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Show', [{ k: 'range', label: 'Opening range', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cVwap', label: 'VWAP', type: 'color' }, { k: 'cHi', label: 'Range high', type: 'color' }, { k: 'cLo', label: 'Range low', type: 'color' }, { k: 'cBuy', label: 'Buy', type: 'color' }, { k: 'cSell', label: 'Sell', type: 'color' }]],
];
export const vdevAlertText = (t: VdevTrade, sym: string, f: (v: number) => string, dev: number): string =>
  `VWAP Deviation · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP ${f(t.target)} (VWAP) · ${Math.abs(dev).toFixed(2)}% ${t.dir === 1 ? 'below' : 'above'} it`;

export function mountVwapDeviation(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<VdevUi>({
    app, id: ID, name: 'VWAP Deviation', icon: '📏', defaults: VDEV_UI, groups: VDEV_GROUPS, perf: true,
    tip: 'BUY / SELL when price is a set % away from the New York session VWAP, with the opening range.',
    note: 'The VWAP and opening range start at 09:30 New York and stay on the chart after 16:00. 3 % suits volatile stocks and coins; gold and indices rarely move that far in a day, so try 0.3 to 1 there. Your script has no exits: the record aims for the VWAP at the signal, with the stop below, and ends with the next session. No spread or commission in it. Closed bars only; nothing is traded, not advice.',
  });
  const volume = chartVolume(app);
  const run = toolCache<VdevResult>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    if ((app.cfg.timeframeMs || 60_000) > 3_600_000) return drawNotice(g, tr, ID, 'VWAP Deviation: use a chart of 1h or lower');
    const vb = volume(S.src, S.custom);
    if (vb?.note) drawNotice(g, tr, ID, `VWAP Deviation: ${vb.note}`);
    if (!vb?.bars.length) return;
    const p = pick<VdevParams>(S, VDEV_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.map(toBar), (b) => runVwapDeviation(b, p), (r, _, li) => {
      const t = r.trades[r.trades.length - 1];
      if (S.alerts && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: vdevAlertText(t, app.feed?.symbol ?? '', fmtP, r.dev[li]) + dirSuffix(dirOf(ID), t) });
    });
    const li = bars.length - 1;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const starts = new Set(res.starts);
      const cut = (i: number) => starts.has(i);
      if (S.range) {
        curve(g, tr, w, res.hi, S.cHi, 1, cut);
        curve(g, tr, w, res.lo, S.cLo, 1, cut);
      }
      curve(g, tr, w, res.vwap, S.cVwap, 2, cut);
      for (const t of res.trades) if (w.inView(t.i)) tag(g, w.X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, t.dir === 1 ? 'BUY' : 'SELL', t.dir === 1 ? S.cBuy : S.cSell);
    });
    if (S.table) {
      const d = res.dev[li], from = res.starts[res.starts.length - 1] ?? 0;
      let far = 0;
      for (let i = from; i <= li; i++) if (Math.abs(res.dev[i]) > Math.abs(far)) far = res.dev[i];
      drawTable(g, tr, ID, 'VWAP DEVIATION', [
        ['VWAP', Number.isFinite(res.vwap[li]) ? fmtP(res.vwap[li]) : 'n/a'],
        ['Deviation', Number.isFinite(d) ? `${d.toFixed(2)}%` : 'n/a', d >= 0 ? S.cBuy : S.cSell],
        ['Largest this session', `${far.toFixed(2)}%`],
        ['Opening range', Number.isFinite(res.hi[li]) ? `${fmtP(res.hi[li])} / ${fmtP(res.lo[li])}` : 'n/a'],
      ]);
    }
    drawPerfPanel(g, tr, ID, 'VWAP DEVIATION', perfOf(res, () => res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.target, t.exitI, t.timed)) },
      visible: () => S.enabled,
    });
  };
}
