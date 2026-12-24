/**
 * Five Forces Score on the chart — Indicators & Strategies → Reversal & momentum. Draws `runForcesSignals` of src/indicators/fiveForces.ts (the user's Pine script "Five Forces Confluence").
 *
 * Usage (main.ts): mountForcesSignals({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Trade } from '../indicators/barTools';
import { FC_DEFAULTS, type FcParams, type FcResult, runForcesSignals } from '../indicators/fiveForces';
import { dirSuffix } from '../notify/dirAlert';
import { dirFlipped, dirOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';
import type { ChartView } from './chart';
import { alpha, arrow, bracket, chartTool, curve, drawNotice, drawTable, inPlot, pick, ribbon, toBar, toolCache, type ToolGroups, tradePanel, tradeText, viewOf } from './chartTool';

const ID = 'five-forces-score';
export type FcUi = FcParams & Record<'band' | 'boll' | 'lines' | 'table' | 'alerts', boolean> & { enabled: boolean; src: VolumeSource; custom: string; cBull: string; cBear: string; cFlat: string };
export const FC_UI: FcUi = { ...FC_DEFAULTS, enabled: false, band: true, boll: true, lines: true, table: true, alerts: true, src: 'auto', custom: 'binance:XAUUSDT', cBull: '#009688', cBear: '#ff9800', cFlat: '#9e9e9e' };
export const FC_GROUPS: ToolGroups<FcUi> = [
  ['Structure and levels', [{ k: 'swing', label: 'Swing bars', num: [2, 20, 1] }, { k: 'look', label: 'Level lookback', num: [5, 200, 1] }, { k: 'near', label: 'At a level within %', num: [0.01, 5, 'any'] }]],
  ['Momentum', [{ k: 'rsi', label: 'RSI length', num: [2, 200, 1] }, { k: 'fast', label: 'MACD fast', num: [2, 200, 1] }, { k: 'slow', label: 'slow', num: [5, 500, 1] }, { k: 'signal', label: 'signal', num: [2, 200, 1] }]],
  ['Volume', [{ k: 'vol', label: 'Average', num: [5, 200, 1] }, { k: 'rel', label: 'Min × average', num: [1, 50, 0.1] }, { k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Compression to trend', [{ k: 'bb', label: 'Band length', num: [5, 200, 1] }, { k: 'bbMult', label: 'Band width', num: [1, 10, 0.1] }, { k: 'adx', label: 'ADX length', num: [2, 100, 1] }, { k: 'trend', label: 'Trend above ADX', num: [5, 80, 1] }]],
  ['Signal and record', [{ k: 'min', label: 'Lowest score (of 5)', num: [1, 5, 1] }, { k: 'sl', label: 'Stop (× ATR)', num: [0.1, 50, 0.1] }, { k: 'rr', label: 'Target (R)', num: [0.1, 50, 0.1] }, { k: 'alerts', label: 'Alerts', type: 'check' }]],
  ['Show', [{ k: 'band', label: 'Levels', type: 'check' }, { k: 'boll', label: 'Bands', type: 'check' }, { k: 'lines', label: 'Newest trade lines', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cFlat', label: 'Neutral', type: 'color' }]],
];
export const fcAlertText = (t: Trade, sym: string, f: (v: number) => string): string => tradeText('Five Forces Score', t, sym, f, 'enough forces agree');

export function mountForcesSignals(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<FcUi>({
    app, id: ID, name: 'Five Forces Score', icon: '✋', defaults: FC_UI, groups: FC_GROUPS, perf: true,
    tip: 'signals when enough of structure, levels, momentum, volume and trend agree.',
    note: 'Volume must confirm, and the score must reach the minimum. After a signal, the same direction needs the net score back near zero, or an opposite signal, first. As in your script, a mixed score (say 2 for and 1 against) already counts as near zero, so a signal can repeat on the next bar. "At a level" is a % of price: 0.25 % is wide on 5-minute gold, so lower it there. Your script has no exits: the record uses the stop and target below, or the next opposite signal. No spread or commission in it. Closed bars only; nothing is traded, not advice.',
  });
  const volume = chartVolume(app);
  const run = toolCache<FcResult>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const vb = volume(S.src, S.custom);
    if (vb?.note) drawNotice(g, tr, ID, `Five Forces Score: ${vb.note}`);
    if (!vb?.bars.length) return;
    const p = pick<FcParams>(S, FC_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.map(toBar), (b) => runForcesSignals(b, p), (r, _, li) => {
      const sym = app.feed?.symbol ?? '';
      const t = r.trades[r.trades.length - 1];
      if (S.alerts && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: fcAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
    });
    const li = bars.length - 1;
    const col = (d: number) => (d > 0 ? S.cBull : d < 0 ? S.cBear : S.cFlat);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.band) ribbon(g, tr, w, res.hi, res.lo, () => S.cFlat, 0.07, 1, 1, 1);
      if (S.boll) for (const v of [res.upper, res.lower]) curve(g, tr, w, v, alpha(S.cFlat, 0.6));
      for (const t of res.trades) arrow(g, tr, w, bars, t.i, t.dir, col(t.dir));
      const last = res.trades[res.trades.length - 1];
      if (last && S.lines && !dirFlipped(ID)) bracket(g, tr, w, last, li, S.cBull, S.cBear);
    });
    if (S.table) {
      const [a, s, m, c] = res.parts[li];
      drawTable(g, tr, ID, 'FIVE FORCES SCORE', [
        ['Structure', a === 1 ? 'Up' : a === -1 ? 'Down' : 'Flat', col(a)],
        ['Level', s === 1 ? 'At support' : s === -1 ? 'At resistance' : 'Mid range', col(s)],
        ['Momentum', m === 1 ? 'Bull' : m === -1 ? 'Bear' : 'Flat', col(m)],
        ['Volume', res.volume[li] ? 'Confirmed' : 'Weak', res.volume[li] ? S.cBull : S.cFlat],
        ['Expansion', c === 1 ? 'Up' : c === -1 ? 'Down' : 'None', col(c)],
        ['Net score', String(res.net[li]), col(res.net[li])],
      ]);
    }
    tradePanel(g, tr, app, ID, 'FIVE FORCES SCORE', res, bars, res.trades, () => S.enabled);
  };
}
