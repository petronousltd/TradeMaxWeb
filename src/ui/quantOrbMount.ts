/**
 * QuantORB on the chart — Indicators & Strategies → Opening range & session. Draws src/indicators/quantOrb.ts
 * (the user's Pine script "TradeX QuantORB"): the day's opening range, entries, stop / target lines and the status table.
 *
 * Usage (main.ts): mountQuantOrb({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { nyDay } from '../indicators/barTools';
import { ORB_DEFAULTS, type OrbDay, type OrbParams, type OrbTrade, runQuantOrb } from '../indicators/quantOrb';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartView } from './chart';
import { chartTool, closedBars, cross, drawNotice, drawTable, hLine, inPlot, pick, tag, toolCache, type ToolGroups, viewOf } from './chartTool';
import { dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';

const ID = 'quant-orb';
export type OrbUi = OrbParams & { enabled: boolean; risk: number; point: number; shade: boolean; table: boolean; aIn: boolean; aOut: boolean; cBull: string; cBear: string; cRange: string };
export const ORB_UI: OrbUi = { ...ORB_DEFAULTS, enabled: false, risk: 500, point: 2, shade: true, table: true, aIn: true, aOut: true, cBull: '#009688', cBear: '#ff9800', cRange: '#9e9e9e' };
export const ORB_GROUPS: ToolGroups<OrbUi> = [
  ['Opening range (New York time)', [{ k: 'from', label: 'From', type: 'time' }, { k: 'to', label: 'to', type: 'time' }, { k: 'cutoff', label: 'Last entry before', type: 'time' }, { k: 'flat', label: 'Flat at', type: 'time' }]],
  ['Rules', [{ k: 'preset', label: 'Preset', options: [['V4.1', 'V4.1 (2R)'], ['V3.1', 'V3.1 (1.5R)']] }, { k: 'min', label: 'Range from', num: [0, 1e6, 'any'] }, { k: 'max', label: 'to (price points)', num: [0, 1e6, 'any'] }, { k: 'perDay', label: 'Trades a day', num: [1, 50, 1] }]],
  ['Size (information only)', [{ k: 'risk', label: 'Money at risk', num: [0, 1e9, 'any'] }, { k: 'point', label: 'Value of one point', num: [0.0001, 1e6, 'any'] }]],
  ['Alerts and view', [{ k: 'aIn', label: 'Alert on entries', type: 'check' }, { k: 'aOut', label: 'on exits', type: 'check' }, { k: 'shade', label: 'Shade open trades', type: 'check' }, { k: 'table', label: 'Status table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cRange', label: 'Range', type: 'color' }]],
];
export const orbAlertText = (t: OrbTrade, sym: string, f: (v: number) => string): string => `QuantORB · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP ${f(t.target)} · opening range breakout`;

export function mountQuantOrb(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<OrbUi>({
    app, id: ID, name: 'QuantORB', icon: '🕤', defaults: ORB_UI, groups: ORB_GROUPS, perf: true,
    tip: 'opening range breakout with size limits, break-even, targets in R and a flatten time.',
    note: 'A close beyond the opening range enters when the range size is inside the limits. The limits are in price points: 10 to 100 suits NQ, so set your own on other markets. V4.1: stop at the other side, 2R, break-even at 1R. V3.1: stop a quarter inside, 1.5R, break-even at 0.75R. Break-even exits count as 0R. No spread or commission in the record. Closed bars only; nothing is traded, not advice.',
  });
  const run = toolCache<{ days: OrbDay[]; trades: OrbTrade[] }>(app);
  let fmtP = String as (v: number) => string;
  const min = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(2));
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    if (min(S.to) <= min(S.from)) return drawNotice(g, tr, ID, 'QuantORB: the range must end after it starts');
    if ((app.cfg.timeframeMs || 60_000) > (min(S.to) - min(S.from)) * 60_000) return drawNotice(g, tr, ID, 'QuantORB: use a chart no slower than the opening range');
    const cb = closedBars(app);
    if (!cb) return;
    const p = pick<OrbParams>(S, ORB_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${cb.key}`, cb.bars, (b) => runQuantOrb(b, p), (r, b, li) => {
      const sym = app.feed?.symbol ?? '';
      const t = r.trades[r.trades.length - 1];
      if (S.aIn && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: orbAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
      if (S.aOut && t?.exitI === li) app.pushEvent({ ts: Date.now(), level: 'info', text: `QuantORB · ${t.dir === 1 ? 'long' : 'short'} closed (${t.how}) · ${sym} ${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(2)}R · price ${fmtP(b[li].c)}` });
    });
    const li = bars.length - 1;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      for (const d of res.days) for (const v of [d.hi, d.lo]) hLine(g, tr, w.X(d.from), w.X(d.to), v, S.cRange, 1, d.ok ? [] : [2, 3]);
      const flipped = dirFlipped(ID);
      for (const t of res.trades) {
        const out = t.exitI ?? li;
        if (out < w.i0 || t.i > w.i1) continue;
        const col = t.dir === 1 ? S.cBull : S.cBear;
        const x0 = w.X(t.i), x1 = w.X(out);
        if (!flipped) {
          if (S.shade) {
            g.fillStyle = `${col}14`;
            g.fillRect(x0, tr.priceTop ?? 0, x1 - x0, tr.priceBottom - (tr.priceTop ?? 0));
          }
          const be = t.beI === undefined ? x1 : w.X(t.beI);
          hLine(g, tr, x0, be, t.stop, S.cBear, 1, [6, 4]);
          if (t.beI !== undefined) hLine(g, tr, be, x1, t.entry, S.cBear, 1, [6, 4]);
          hLine(g, tr, x0, x1, t.target, S.cBull, 1, [6, 4]);
          if (t.exitI !== undefined) {
            if (t.how === 'target') {
              g.fillStyle = S.cBull;
              g.beginPath();
              g.arc(x1, tr.pToY(t.target), 4, 0, Math.PI * 2);
              g.fill();
            } else cross(g, x1, tr.pToY(t.how === 'stop' ? t.stop : t.how === 'break-even' ? t.entry : bars[t.exitI].c), S.cBear);
          }
        }
        if (w.inView(t.i)) tag(g, x0, tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, t.dir === 1 ? 'LONG' : 'SHORT', col);
      }
    });
    if (S.table) {
      const d = res.days[res.days.length - 1], t = res.trades[res.trades.length - 1];
      const open = t && t.exitI === undefined ? t : undefined;
      const today = d && nyDay(bars[d.from].t) === nyDay(bars[li].t);
      const size = open ? Math.floor(S.risk / (Math.abs(open.entry - open.stop) * S.point)) : undefined;
      drawTable(g, tr, ID, 'QUANTORB', [
        ['Preset', S.preset],
        ['Range high', d ? fmtP(d.hi) : 'n/a', S.cBull],
        ['Range low', d ? fmtP(d.lo) : 'n/a', S.cBear],
        ['Range size', d ? `${fmtP(d.hi - d.lo)}${d.ok ? '' : ' (outside limits)'}` : 'n/a', d && !d.ok ? '#ffb74d' : undefined],
        ['Trades today', String(today ? d.trades : 0)],
        ['Open trade', open ? (open.dir === 1 ? 'Long' : 'Short') : 'Flat', open ? (open.dir === 1 ? S.cBull : S.cBear) : undefined],
        ['Stop / target', open ? `${fmtP(open.beI === undefined ? open.stop : open.entry)} / ${fmtP(open.target)}` : 'n/a'],
        ['Size (info)', size === undefined ? 'n/a' : String(size)],
      ]);
    }
    const fit = res.days.filter((d) => d.ok).length;
    if (res.days.length > 3 && !fit) drawNotice(g, tr, ID, `QuantORB: no opening range was between ${S.min} and ${S.max} points. Change the limits`);
    drawPerfPanel(g, tr, ID, 'QUANTORB', perfOf(res, () => res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.r === 0 ? undefined : t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.target, t.exitI, t.timed)) },
      extra: [['DAYS IN LIMITS', `${fit} of ${res.days.length}`], ['BREAK-EVEN', String(res.trades.filter((t) => t.how === 'break-even').length)]],
      visible: () => S.enabled,
    });
  };
}
