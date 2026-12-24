/**
 * OTE Sweep Reversal on the chart — Indicators & Strategies → FVG · OTE · zones. Draws src/indicators/oteSweep.ts (the user's written rules).
 *
 * Usage (main.ts): mountOteSweep({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { lastClosed } from '../indicators/dolShared';
import { newestGap, OTE_DEFAULTS, type OteOrder, type OteParams, type OteResult, runOteSweep } from '../indicators/oteSweep';
import { dirSuffix } from '../notify/dirAlert';
import { dirFlipped, dirOf } from './perfPanel';
import { higherCandles } from './sourceCandles';
import type { ChartView } from './chart';
import { bracket, chartTool, closedBars, dotAt, drawNotice, drawTable, HTF_OPTIONS, inPlot, pick, tag, toolCache, type ToolGroups, tradePanel, tradeText, viewOf } from './chartTool';

const ID = 'ote-sweep';
export type OteUi = OteParams & Record<'lines' | 'sweepsOn' | 'table' | 'alerts', boolean> & { enabled: boolean; gapTf: number; cBull: string; cBear: string };
export const OTE_UI: OteUi = { ...OTE_DEFAULTS, enabled: false, lines: true, sweepsOn: true, table: true, alerts: true, gapTf: 300_000, cBull: '#26a69a', cBear: '#ef5350' };
export const OTE_GROUPS: ToolGroups<OteUi> = [
  ['Rules', [{ k: 'swing', label: 'Swing bars', num: [1, 20, 1] }, { k: 'wick', label: 'Rejection wick from %', num: [1, 100, 1] }, { k: 'level', label: 'Retracement', num: [0.1, 0.95, 0.01] }, { k: 'gapTf', label: 'Gap timeframe', options: HTF_OPTIONS }]],
  ['Most candles for each step', [{ k: 'toWick', label: 'Wick', num: [1, 500, 1] }, { k: 'toPull', label: 'First retracement', num: [1, 500, 1] }, { k: 'toGap', label: 'Gap', num: [1, 500, 1] }, { k: 'toEntry', label: 'Second retracement', num: [1, 500, 1] }, { k: 'wait', label: 'Order waits', num: [1, 500, 1] }]],
  ['Exits', [{ k: 'stop', label: 'Stop at', options: [['swing', 'The swept swing'], ['wick', 'The end of the sweep']] }, { k: 'rr', label: 'Target (R)', num: [0.1, 50, 0.1] }]],
  ['Show and alerts', [{ k: 'alerts', label: 'Alerts', type: 'check' }, { k: 'sweepsOn', label: 'Sweep of each order', type: 'check' }, { k: 'lines', label: 'Newest trade lines', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }]],
];
export const oteAlertText = (t: OteOrder, sym: string, f: (v: number) => string): string => tradeText('OTE Sweep Reversal', t, sym, f, 'limit order at the retracement');
const STEPS = ['Waiting for a sweep', 'Swept', 'Rejection wick', 'First retracement', 'Gap formed'];

export function mountOteSweep(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<OteUi>({
    app, id: ID, name: 'OTE Sweep Reversal', icon: '🌪️', defaults: OTE_UI, groups: OTE_GROUPS, perf: true,
    tip: 'sweep, rejection wick, retracement, higher-timeframe gap, second retracement: a limit order at 0.62.',
    note: 'Made for NQ on 3 minutes. The written rules give two sets of time limits: 40 candles for each step (used here) and 5 / 30 / 15 / 15 in the description; set those above if you prefer them. The stop is the swept swing, as in the order rules; the sweep went past it, so it is tight. The target is 2R. If price is already past the level when the order is sent, it fills at that close; the stop can then be very near, which makes the R of a win large. When the chart is as slow as the gap timeframe, its own candles are used. No spread or commission in the record. Closed bars only; nothing is traded, not advice.',
  });
  const run = toolCache<OteResult>(app);
  const higher = higherCandles(app, 20_000);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return;
    const tf = app.cfg.timeframeMs || 60_000;
    const own = tf >= S.gapTf;
    const h = own ? undefined : higher(S.gapTf, app.fp!.bars[app.fp!.bars.length - 1].start);
    if (h === '…') return drawNotice(g, tr, ID, 'OTE Sweep Reversal: loading the gap timeframe…');
    if (h === 'n/a') return drawNotice(g, tr, ID, 'OTE Sweep Reversal: this feed has no candles for the gap timeframe');
    const list: Bar[] = h ?? [];
    const p = pick<OteParams>(S, OTE_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${S.gapTf}|${cb.key}|${list.length}@${list[list.length - 1]?.t}`, cb.bars, (b) => runOteSweep(b, p, own ? newestGap(b, tf) : lastClosed(b, list, S.gapTf, newestGap(list, S.gapTf), undefined)), (r, _, li) => {
      const o = r.orders[r.orders.length - 1];
      if (S.alerts && o?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: oteAlertText(o, app.feed?.symbol ?? '', fmtP) + dirSuffix(dirOf(ID), o) });
    });
    const li = bars.length - 1;
    const o = res.orders[res.orders.length - 1];
    const resting = o && o.fill === undefined && o.dropped === undefined;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const col = (d: number) => (d === 1 ? S.cBull : S.cBear);
      for (const q of S.sweepsOn ? res.orders : []) dotAt(g, tr, w, bars, q.sweep, q.dir, col(q.dir), 6, 2.5);
      for (const t of res.trades) if (w.inView(t.i)) tag(g, w.X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, t.dir === 1 ? 'LONG' : 'SHORT', col(t.dir));
      if (resting && !dirFlipped(ID)) bracket(g, tr, w, o, li, S.cBull, S.cBear);
      else {
        const last = res.trades[res.trades.length - 1];
        if (last && S.lines && !dirFlipped(ID)) bracket(g, tr, w, last, li, S.cBull, S.cBear);
      }
    });
    if (S.table)
      drawTable(g, tr, ID, 'OTE SWEEP REVERSAL', [
        ['Long', STEPS[res.steps.long], res.steps.long ? S.cBull : undefined],
        ['Short', STEPS[res.steps.short], res.steps.short ? S.cBear : undefined],
        ['Order', resting ? `${o.dir === 1 ? 'Buy' : 'Sell'} limit ${fmtP(o.entry)}` : 'None'],
        ['Filled', `${res.trades.length} of ${res.orders.length}`],
      ]);
    tradePanel(g, tr, app, ID, 'OTE SWEEP REVERSAL', res, bars, res.trades, () => S.enabled);
  };
}
