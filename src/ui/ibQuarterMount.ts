/**
 * IB 25/75 on the chart — Indicators & Strategies → Opening range & session. Draws src/indicators/ibQuarter.ts (the user's Pine script "IB 25/75").
 *
 * Usage (main.ts): mountIbQuarter({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { biasPerBar, emaBias } from '../indicators/dolShared';
import { IB_DEFAULTS, type IbParams, type IbResult, type IbTrade, runIbQuarter } from '../indicators/ibQuarter';
import { dirSuffix } from '../notify/dirAlert';
import { dirFlipped, dirOf } from './perfPanel';
import { dayKindOf, higherCandles } from './sourceCandles';
import type { ChartView } from './chart';
import { bracket, chartTool, closedBars, drawNotice, drawTable, hLine, HTF_OPTIONS, inPlot, pick, tag, toolCache, type ToolGroups, tradePanel, tradeText, trendRow, viewOf, zone } from './chartTool';

const ID = 'ib-quarter';
export type IbUi = IbParams & Record<'gapsOn' | 'lines' | 'table' | 'alerts', boolean> & { enabled: boolean; tf: number; ema: number; gapMax: number; cBull: string; cBear: string; cRange: string; cMid: string };
export const IB_UI: IbUi = { ...IB_DEFAULTS, enabled: false, gapsOn: true, lines: true, table: true, alerts: true, tf: 3_600_000, ema: 50, gapMax: 8, cBull: '#2dd4bf', cBear: '#f59e0b', cRange: '#787b86', cMid: '#9598a1' };
export const IB_GROUPS: ToolGroups<IbUi> = [
  ['Initial balance', [{ k: 'hours', label: 'Hours (New York)', type: 'session' }]],
  ['Trend filter', [{ k: 'tf', label: 'Timeframe', options: HTF_OPTIONS }, { k: 'ema', label: 'EMA', num: [1, 500, 1] }]],
  ['Fair-value gaps', [{ k: 'gapsOn', label: 'Show', type: 'check' }, { k: 'gapMax', label: 'Newest', num: [1, 100, 1] }, { k: 'gapFrom', label: 'Bars after the balance', num: [0, 100, 1] }]],
  ['Record and alerts', [{ k: 'rr', label: 'Target (R)', num: [0.1, 50, 0.1] }, { k: 'alerts', label: 'Alerts', type: 'check' }]],
  ['Show', [{ k: 'lines', label: 'Newest trade lines', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cRange', label: 'Range', type: 'color' }, { k: 'cMid', label: 'Middle', type: 'color' }]],
];
export const ibAlertText = (t: IbTrade, sym: string, f: (v: number) => string): string => tradeText('IB 25/75', t, sym, f, `close through the ${t.dir === 1 ? '25' : '75'}% line${t.gap ? ' with a gap on it' : ''}`);

export function mountIbQuarter(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<IbUi>({
    app, id: ID, name: 'IB 25/75', icon: '⚖️', defaults: IB_UI, groups: IB_GROUPS, perf: true,
    tip: 'the first New York hour with its 25 and 75 % lines and trend-filtered entries.',
    note: 'Long: a close up through the 25 % line in an up trend. Short: a close down through the 75 % line in a down trend. One signal a side until price closes out of the far side of the range. Your script has no exits: the record enters at that close, stops at the far side of the range, aims for the R below and ends with the trading day. No spread or commission in it. Closed bars only; nothing is traded, not advice.',
  });
  const run = toolCache<IbResult & { trend: number[] }>(app);
  const higher = higherCandles(app, 3000);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const tf = app.cfg.timeframeMs || 60_000;
    if (tf > 1_800_000) return drawNotice(g, tr, ID, 'IB 25/75: use a chart of 30m or lower');
    const cb = closedBars(app);
    if (!cb) return;
    const h = higher(S.tf, app.fp!.bars[app.fp!.bars.length - 1].start);
    if (h === '…') return drawNotice(g, tr, ID, 'IB 25/75: loading the trend timeframe…');
    const list: Bar[] = typeof h === 'string' ? [] : h;
    const p = pick<IbParams>(S, IB_DEFAULTS);
    const day = dayKindOf(app);
    const { bars, res } = run(`${JSON.stringify(p)}|${S.tf}|${S.ema}|${day}|${cb.key}|${list.length}@${list[list.length - 1]?.t}`, cb.bars, (b) => {
      const trend = biasPerBar(b, list, S.tf, emaBias(list, S.ema));
      return { ...runIbQuarter(b, p, trend, day), trend };
    }, (r, _, li) => {
      const sym = app.feed?.symbol ?? '';
      const t = r.trades[r.trades.length - 1];
      if (S.alerts && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: ibAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
    });
    const li = bars.length - 1;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      for (const d of res.days) {
        if (d.to < w.i0 || d.from > w.i1) continue;
        const x0 = w.X(d.from), x1 = w.X(d.to);
        zone(g, tr, x0, x1, d.hi, d.lo, S.cRange, 0.07);
        for (const [f, c, dash] of [[0, S.cRange, []], [0.25, S.cBull, []], [0.5, S.cMid, [2, 3]], [0.75, S.cBear, []], [1, S.cRange, []]] as Array<[number, string, number[]]>) hLine(g, tr, x0, x1, d.lo + (d.hi - d.lo) * f, c, 1, dash);
      }
      for (const q of S.gapsOn ? res.gaps.slice(-S.gapMax) : []) zone(g, tr, w.X(q.i - 2), w.X(q.i), q.top, q.bot, q.dir === 1 ? S.cBull : S.cBear, 0.15, 0.6);
      for (const t of res.trades) if (w.inView(t.i)) tag(g, w.X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, `${t.dir === 1 ? 'IB25' : 'IB75'}${t.gap ? ' + FVG' : ''}`, t.dir === 1 ? S.cBull : S.cBear);
      const last = res.trades[res.trades.length - 1];
      if (last && S.lines && !dirFlipped(ID)) bracket(g, tr, w, last, li, S.cBull, S.cBear);
    });
    if (S.table) {
      const d = res.locked ? res.days[res.days.length - 1] : undefined;
      drawTable(g, tr, ID, 'IB 25/75', [
        trendRow('Trend', list.length < S.ema ? 'n/a' : res.trend[li], S.cBull, S.cBear),
        ['Balance', d ? 'Complete' : 'Not yet', d ? S.cBull : S.cMid],
        ['25% / 75%', d ? `${fmtP(d.lo + (d.hi - d.lo) / 4)} / ${fmtP(d.hi - (d.hi - d.lo) / 4)}` : 'n/a'],
      ]);
    }
    tradePanel(g, tr, app, ID, 'IB 25/75', res, bars, res.trades, () => S.enabled);
  };
}
