/**
 * Directional Dots on the chart — Indicators & Strategies → Reversal & momentum. Draws src/indicators/directionalDots.ts (the user's Pine script "Directional Dots Suite").
 *
 * Usage (main.ts): mountDirectionalDots({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar, Trade } from '../indicators/barTools';
import { DD_DEFAULTS, type DdParams, type DdResult, emaStack, runDirectionalDots } from '../indicators/directionalDots';
import { dirSuffix } from '../notify/dirAlert';
import { dirFlipped, dirOf } from './perfPanel';
import { higherCandles } from './sourceCandles';
import type { ChartView } from './chart';
import { alpha, arrow, bracket, chartTool, closedBars, dotAt, drawTable, HTF_OPTIONS, inPlot, paintBar, perList, pick, ribbon, toolCache, type ToolGroups, tradePanel, tradeText, viewOf, zone } from './chartTool';

const ID = 'directional-dots';
type Show = 'ribbonOn' | 'price' | 'candles' | 'sweeps' | 'zonesOn' | 'cautionOn' | 'table' | 'lines' | 'aDot' | 'aSweep';
export type DdUi = DdParams & Record<Show, boolean> & { enabled: boolean; extend: number; max: number; tf1: number; tf2: number; tf3: number; cBull: string; cBear: string; cFlat: string; cCare: string };
export const DD_UI: DdUi = { ...DD_DEFAULTS, enabled: false, ribbonOn: true, price: true, candles: true, sweeps: true, zonesOn: true, cautionOn: true, table: true, lines: true, aDot: true, aSweep: false, extend: 30, max: 6, tf1: 900_000, tf2: 3_600_000, tf3: 14_400_000, cBull: '#00897b', cBear: '#ff5252', cFlat: '#9e9e9e', cCare: '#ffeb3b' };
export const DD_GROUPS: ToolGroups<DdUi> = [
  ['Trend', [{ k: 'fast', label: 'Fast EMA', num: [1, 1000, 1] }, { k: 'mid', label: 'Mid EMA', num: [1, 1000, 1] }, { k: 'slow', label: 'Slow EMA', num: [1, 2000, 1] }, { k: 'ribbonOn', label: 'Ribbon', type: 'check' }, { k: 'price', label: 'Colour slow EMA by price', type: 'check' }]],
  ['Momentum', [{ k: 'rsi', label: 'RSI length', num: [2, 200, 1] }, { k: 'smooth', label: 'Smoothing', num: [1, 200, 1] }, { k: 'candles', label: 'Colour candles', type: 'check' }, { k: 'cautionOn', label: 'Caution dots', type: 'check' }]],
  ['Sweeps and zones', [{ k: 'left', label: 'Swing bars left', num: [1, 50, 1] }, { k: 'right', label: 'right', num: [1, 50, 1] }, { k: 'sweeps', label: 'Sweeps', type: 'check' }, { k: 'zonesOn', label: 'Zones', type: 'check' }, { k: 'max', label: 'Zones a side', num: [1, 30, 1] }, { k: 'extend', label: 'Zone length (bars)', num: [1, 500, 1] }]],
  ['Timeframe table', [{ k: 'table', label: 'Show', type: 'check' }, { k: 'tf1', label: '', options: HTF_OPTIONS }, { k: 'tf2', label: '', options: HTF_OPTIONS }, { k: 'tf3', label: '', options: HTF_OPTIONS }]],
  ['Record and alerts', [{ k: 'sl', label: 'Stop (× ATR)', num: [0.1, 50, 0.1] }, { k: 'rr', label: 'Target (R)', num: [0.1, 50, 0.1] }, { k: 'lines', label: 'Newest trade lines', type: 'check' }, { k: 'aDot', label: 'Alert on dots', type: 'check' }, { k: 'aSweep', label: 'on sweeps', type: 'check' }]],
  ['Colours', [{ k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cFlat', label: 'Mixed', type: 'color' }, { k: 'cCare', label: 'Caution', type: 'color' }]],
];
export const ddAlertText = (t: Trade, sym: string, f: (v: number) => string): string => tradeText('Directional Dots', t, sym, f, 'trend and momentum line up');

export function mountDirectionalDots(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<DdUi>({
    app, id: ID, name: 'Directional Dots', icon: '🔵', defaults: DD_UI, groups: DD_GROUPS, perf: true,
    tip: 'a dot when price, three EMAs and momentum line up, with sweeps, zones and a timeframe table.',
    note: 'A dot shows once per direction, when the EMAs are stacked and momentum grows that way. Yellow dots warn that price is stretched or volatility is very low. Your script has no exits: the record uses the stop and target below, or the next opposite signal. No spread or commission in it. Closed bars only; nothing is traded, not advice.',
  });
  const run = toolCache<DdResult>(app);
  const higher = higherCandles(app, 1000);
  let stacks: { key: string; of: (b: Bar[]) => number } | undefined;
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return;
    const p = pick<DdParams>(S, DD_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${cb.key}`, cb.bars, (b) => runDirectionalDots(b, p), (r, b, li) => {
      const sym = app.feed?.symbol ?? '';
      const t = r.trades[r.trades.length - 1];
      if (S.aDot && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: ddAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
      const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'info', text: `Directional Dots · ${text} · ${app.feed?.symbol ?? ''} at ${fmtP(b[li].c)}` });
      for (const q of S.aSweep ? r.sweeps.slice(-2) : []) if (q.i === li) say(`${q.dir === 1 ? 'low' : 'high'} swept`);
    });
    const li = bars.length - 1;
    const col = (d: number) => (d === 1 ? S.cBull : d === -1 ? S.cBear : S.cFlat);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.zonesOn)
        for (const d of [1, -1] as const)
          for (const q of res.zones.filter((z) => z.dir === d).slice(-S.max)) zone(g, tr, w.X(q.i), w.X(q.i + p.right + S.extend), q.p + q.half, q.p - q.half, d === 1 ? S.cBear : S.cBull, 0.15, 0.6);
      if (S.candles) for (let i = w.i0; i <= w.i1; i++) if (Number.isFinite(res.mom[i])) paintBar(g, tr, bars[i], alpha(res.mom[i] >= 0 ? S.cBull : S.cBear, 0.4 + 0.6 * Math.min(1, Math.abs(res.mom[i]) / 20)));
      if (S.ribbonOn) ribbon(g, tr, w, res.e[0], res.e[1], (i) => col(res.stack[i]), 0.2, 1, 1);
      ribbon(g, tr, w, res.e[2], res.e[2], (i) => (S.price ? col(bars[i].c >= res.e[2][i] ? 1 : -1) : S.cFlat), 0, 3, 0);
      for (let i = w.i0; i <= w.i1; i++) if (S.cautionOn && res.caution[i]) dotAt(g, tr, w, bars, i, -1, S.cCare, 6, 1.5);
      for (const q of S.sweeps ? res.sweeps : []) arrow(g, tr, w, bars, q.i, q.dir, col(q.dir), 14);
      for (const t of res.trades) dotAt(g, tr, w, bars, t.i, t.dir, col(t.dir), 9, 4);
      const last = res.trades[res.trades.length - 1];
      if (last && S.lines && !dirFlipped(ID)) bracket(g, tr, w, last, li, S.cBull, S.cBear);
    });
    if (S.table) {
      const lens = [S.fast, S.mid, S.slow] as [number, number, number];
      if (stacks?.key !== lens.join()) stacks = { key: lens.join(), of: perList((b) => (b.length < S.slow ? NaN : emaStack(b, lens).stack[b.length - 1])) };
      const end = bars[li].t + (app.cfg.timeframeMs || 60_000);
      drawTable(g, tr, ID, 'DIRECTIONAL DOTS', [S.tf1, S.tf2, S.tf3].map((tf): [string, string, string] => {
        const h = higher(tf, end);
        const v = typeof h === 'string' ? h : stacks!.of(h);
        return [HTF_OPTIONS.find(([x]) => x === tf)?.[1] ?? '', typeof v === 'string' ? v : v === 1 ? 'Bull' : v === -1 ? 'Bear' : Number.isNaN(v) ? 'n/a' : 'Mixed', typeof v === 'string' ? S.cFlat : col(v)];
      }));
    }
    tradePanel(g, tr, app, ID, 'DIRECTIONAL DOTS', res, bars, res.trades, () => S.enabled);
  };
}
