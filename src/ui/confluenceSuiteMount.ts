/**
 * Confluence Suite on the chart — Indicators & Strategies → Flow & Reversal. Draws src/indicators/confluenceSuite.ts (the
 * user's Pine script): zero-lag trend with its shadow, power signals, regime background, volatility bands, candle colours.
 *
 * Usage (main.ts): mountConfluenceSuite({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { CS_DEFAULTS, type CsParams, type CsResult, runConfluenceSuite } from '../indicators/confluenceSuite';
import { dirSuffix } from '../notify/dirAlert';
import type { Trade } from '../indicators/barTools';
import type { ChartView } from './chart';
import { alpha, arrow, bracket, chartTool, drawNotice, drawTable, inPlot, paintBar, pick, ribbon, tag, toBar, toolCache, type ToolGroups, tradePanel, tradeText, viewOf } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'confluence-suite';
export type CsUi = CsParams & { enabled: boolean; src: VolumeSource; custom: string; cBull: string; cBear: string; cRange: string; cUp: string; cDown: string } & Record<'trendOn' | 'bandsOn' | 'regimeOn' | 'signals' | 'flipsOn' | 'table' | 'aPower' | 'aFlip', boolean>;
export const CS_UI: CsUi = { ...CS_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', trendOn: true, bandsOn: true, regimeOn: true, signals: true, flipsOn: true, table: true, aPower: true, aFlip: false, cBull: '#00897b', cBear: '#ff5252', cRange: '#2196f3', cUp: '#4caf50', cDown: '#9c27b0' };
export const CS_GROUPS: ToolGroups<CsUi> = [
  ['Smooth trend', [{ k: 'trend', label: 'Length', num: [2, 500, 1] }, { k: 'slope', label: 'Slope lookback', num: [1, 200, 1] }, { k: 'window', label: 'Agreement window', num: [5, 500, 1] }, { k: 'fast', label: 'Signal fast', num: [2, 500, 1] }, { k: 'slow', label: 'slow', num: [3, 500, 1] }]],
  ['Trend or range', [{ k: 'dmi', label: 'DMI length', num: [2, 200, 1] }, { k: 'strong', label: 'Trend above ADX', num: [5, 100, 0.5] }]],
  ['Volatility bands', [{ k: 'band', label: 'Length', num: [5, 500, 1] }, { k: 'mult', label: 'Multiplier', num: [0.5, 20, 0.1] }, { k: 'squeeze', label: 'Squeeze lookback', num: [10, 1000, 1] }]],
  ['Candle colours', [{ k: 'candles', label: 'By', options: [['Off', 'Off'], ['Volume', 'Volume'], ['Trend', 'Trend'], ['Momentum', 'Momentum']] }, { k: 'volMult', label: 'High volume (× average)', num: [1, 50, 0.1] }, { k: 'rsi', label: 'Momentum RSI', num: [2, 200, 1] }, { k: 'src', label: 'Volume source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Record and alerts', [{ k: 'sl', label: 'Stop (× ATR)', num: [0.1, 50, 0.1] }, { k: 'rr', label: 'Target (R)', num: [0.1, 50, 0.1] }, { k: 'aPower', label: 'Alert on power signals', type: 'check' }, { k: 'aFlip', label: 'on trend flips', type: 'check' }]],
  ['Show', [{ k: 'trendOn', label: 'Trend line', type: 'check' }, { k: 'signals', label: 'Power signals', type: 'check' }, { k: 'flipsOn', label: 'Flip labels', type: 'check' }, { k: 'bandsOn', label: 'Bands', type: 'check' }, { k: 'regimeOn', label: 'Trend / range shade', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cRange', label: 'Range', type: 'color' }, { k: 'cUp', label: 'Bands up', type: 'color' }, { k: 'cDown', label: 'Bands down', type: 'color' }]],
];
export const csAlertText = (t: Trade, sym: string, f: (v: number) => string): string => tradeText('Confluence Suite', t, sym, f, 'power signal');

export function mountConfluenceSuite(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<CsUi>({
    app, id: ID, name: 'Confluence Suite', icon: '🧩', defaults: CS_UI, groups: CS_GROUPS, perf: true,
    tip: 'zero-lag trend with power signals, trend or range shade, volatility bands and candle colours.',
    note: 'A power signal = the fast zero-lag line crosses the slow one in the direction of the trend line. The % on a flip (your script calls it confidence) is the share of recent steps that already went that way, not a chance of winning. Your script has no exits: the record uses the stop and target below, or the next opposite signal. No spread or commission in it. Closed bars only; nothing is traded, not advice.',
  });
  const PAINT = () => ({ bull: S.cBull, bear: S.cBear, volUp: '#2196f3', volDown: '#ff5252', hot: '#ffeb3b', cold: '#e040fb' });
  const volume = chartVolume(app);
  const run = toolCache<CsResult>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    // Only the volume colours need volume: without them the chart's own bars do.
    const needs = S.candles === 'Volume';
    const vb = volume(needs ? S.src : 'chart', S.custom);
    if (needs && vb?.note) drawNotice(g, tr, ID, `Confluence Suite: ${vb.note}`);
    if (!vb?.bars.length) return;
    const p = pick<CsParams>(S, CS_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.map(toBar), (b) => runConfluenceSuite(b, p), (r, b, li) => {
      const sym = app.feed?.symbol ?? '';
      const t = r.trades[r.trades.length - 1], f = r.flips[r.flips.length - 1];
      if (S.aPower && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: csAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
      if (S.aFlip && f?.i === li) app.pushEvent({ ts: Date.now(), level: 'info', text: `Confluence Suite · trend flipped ${f.dir === 1 ? 'up' : 'down'} · ${sym} at ${fmtP(b[li].c)}` });
    });
    const li = bars.length - 1;
    const trendCol = (i: number) => (res.up[i] ? S.cBull : S.cBear);
    const bandCol = (i: number) => (res.bandUp[i] ? S.cUp : S.cDown);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const top = tr.priceTop ?? 0;
      const paint = PAINT();
      for (let i = w.i0; i <= w.i1; i++) {
        const r = res.regime[i];
        if (S.regimeOn && r !== undefined) {
          g.fillStyle = alpha(r === 0 ? S.cRange : r === 1 ? S.cBull : S.cBear, 0.08);
          g.fillRect(w.X(i) - w.bw / 2, top, w.bw, tr.priceBottom - top);
        }
      }
      if (S.bandsOn) ribbon(g, tr, w, res.upper, res.lower, bandCol, 0.07, 1, 1, 1);
      for (let i = w.i0; i <= w.i1; i++) {
        const k = res.paint[i];
        if (k) paintBar(g, tr, bars[i], paint[k]);
        if (S.bandsOn && res.tight[i]) {
          g.fillStyle = '#ffeb3b';
          g.beginPath();
          g.arc(w.X(i), tr.pToY(bars[i].l) + 5, 1.5, 0, Math.PI * 2);
          g.fill();
        }
      }
      if (S.trendOn) ribbon(g, tr, w, res.line, res.shadow, trendCol, 0.15, 2, 1, 0.3);
      if (S.flipsOn) for (const f of res.flips) if (w.inView(f.i)) tag(g, w.X(f.i), tr.pToY(f.dir === 1 ? bars[f.i].l : bars[f.i].h) + f.dir * 28, `${Math.round(res.agree[f.i])}%`, trendCol(f.i));
      if (!S.signals) return;
      for (const t of res.trades) {
        if (!w.inView(t.i)) continue;
        arrow(g, tr, w, bars, t.i, t.dir, t.dir === 1 ? S.cBull : S.cBear);
      }
      const last = res.trades[res.trades.length - 1];
      if (last && !dirFlipped(ID)) bracket(g, tr, w, last, li, S.cBull, S.cBear);
    });
    if (S.table) {
      const r = res.regime[li];
      drawTable(g, tr, ID, 'CONFLUENCE SUITE', [
        ['Trend', res.up[li] ? 'Bullish' : 'Bearish', trendCol(li)],
        ['Steps in agreement', Number.isFinite(res.agree[li]) ? `${Math.round(res.agree[li])}%` : 'n/a'],
        ['Regime', r === undefined ? 'n/a' : r === 0 ? 'Range / accumulation' : r === 1 ? 'Uptrend' : 'Downtrend', r === 0 ? S.cRange : r === 1 ? S.cBull : S.cBear],
        ['Volatility', res.tight[li] ? 'Squeeze' : 'Expansion', bandCol(li)],
      ]);
    }
    tradePanel(g, tr, app, ID, 'CONFLUENCE SUITE', res, bars, res.trades, () => S.enabled);
  };
}
