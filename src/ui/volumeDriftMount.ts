/**
 * Volume Drift on the chart — Indicators & Strategies → Flow & Reversal. Draws src/indicators/volumeDrift.ts (the user's
 * Pine script "Volume Drift Trailing System"): trailing level, projection, BUY / SELL with the newest trade's boxes, the
 * best-of-144 table and the 8-timeframe table.
 *
 * Usage (main.ts): mountVolumeDrift({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { TF_WEEK } from '../core/timeframes';
import { runVolumeDrift, VD_DEFAULTS, type VdOpt, vdOptimize, type VdParams, type VdResult, type VdTrade, vdTrend } from '../indicators/volumeDrift';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartView } from './chart';
import { chartTool, curve, drawNotice, drawTable, inPlot, note, pick, tag, toBar, toolCache, type ToolGroups, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';
import { chartVolume, higherCandles, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'volume-drift';
export type VdUi = VdParams & { enabled: boolean; src: VolumeSource; custom: string; opt: boolean; pBase: number; pStep: number; mBase: number; mStep: number; minTrades: number; tfs: boolean; boxes: boolean; alerts: boolean; cBull: string; cBear: string };
export const VD_UI: VdUi = { ...VD_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', opt: true, pBase: 8, pStep: 3, mBase: 1, mStep: 0.5, minTrades: 5, tfs: true, boxes: true, alerts: true, cBull: '#4caf50', cBear: '#ff5252' };
export const VD_GROUPS: ToolGroups<VdUi> = [
  ['Pressure and momentum', [{ k: 'pressure', label: 'Pressure bars', num: [1, 500, 1] }, { k: 'fast', label: 'Fast EMA', num: [1, 500, 1] }, { k: 'slow', label: 'Slow EMA', num: [1, 500, 1] }, { k: 'stdLen', label: 'Deviation length', num: [2, 500, 1] }]],
  ['Envelope', [{ k: 'atrLen', label: 'ATR length', num: [1, 200, 1] }, { k: 'envMult', label: '× ATR', num: [0.1, 50, 0.1] }, { k: 'projLen', label: 'Projection EMA', num: [1, 200, 1] }]],
  ['Signals', [{ k: 'sens', label: 'Sensitivity', options: [['Low', 'Low'], ['Medium', 'Medium'], ['High', 'High']] }, { k: 'baseLen', label: 'Base EMA', num: [1, 500, 1] }, { k: 'useTrend', label: 'Trend EMA filter', type: 'check' }, { k: 'trendLen', label: 'length', num: [1, 1000, 1] }, { k: 'alerts', label: 'Alerts', type: 'check' }]],
  ['Trade', [{ k: 'swing', label: 'Stop: swing of bars', num: [2, 500, 1] }, { k: 'rr', label: 'Target (R)', num: [0.1, 50, 0.1] }, { k: 'useMaxSl', label: 'Skip stops wider than', type: 'check' }, { k: 'maxSl', label: '% of price', num: [0.1, 100, 0.1] }, { k: 'boxes', label: 'Newest trade boxes', type: 'check' }]],
  ['Volume data', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Best of 144', [{ k: 'opt', label: 'Show', type: 'check' }, { k: 'pBase', label: 'Period from', num: [2, 200, 1] }, { k: 'pStep', label: 'step', num: [1, 100, 1] }, { k: 'mBase', label: 'Multiplier from', num: [0.1, 50, 0.1] }, { k: 'mStep', label: 'step', num: [0.1, 20, 0.1] }, { k: 'minTrades', label: 'Min trades', num: [1, 10000, 1] }]],
  ['Show', [{ k: 'tfs', label: '8-timeframe table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }]],
];
export const vdAlertText = (t: VdTrade, sym: string, f: (v: number) => string): string => `Volume Drift · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP ${f(t.target)}`;
const TFS: ReadonlyArray<readonly [string, number]> = [['1m', 60_000], ['5m', 300_000], ['15m', 900_000], ['30m', 1_800_000], ['1H', 3_600_000], ['4H', 14_400_000], ['1D', 86_400_000], ['1W', TF_WEEK]];

export function mountVolumeDrift(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<VdUi>({
    app, id: ID, name: 'Volume Drift', icon: '🌀', defaults: VD_UI, groups: VD_GROUPS, perf: true,
    tip: 'volume-pressure trailing level with BUY / SELL, stop at the swing and an 8-timeframe table.',
    note: 'BUY / SELL = the close crosses the trailing level and agrees with the base and trend EMAs, one trade at a time. The record counts the stop first when a bar touches both, and has no spread or commission. "Best of 144" tests a plain supertrend, not this tool\'s settings, and picks the highest win rate after the fact: expect less from it in the future. Closed bars only; nothing is traded, not advice.',
  });
  const volume = chartVolume(app);
  const higher = higherCandles(app, 500);
  const run = toolCache<VdResult & { best?: VdOpt }>(app);
  const trends = new Map<object, ReturnType<typeof vdTrend>>();
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const vb = volume(S.src, S.custom);
    if (vb?.note) drawNotice(g, tr, ID, `Volume Drift: ${vb.note}`);
    if (!vb?.bars.length) return;
    const p = pick<VdParams>(S, VD_DEFAULTS);
    const o = [S.opt, S.pBase, S.pStep, S.mBase, S.mStep, S.minTrades];
    const { bars, res } = run(`${JSON.stringify(p)}|${o}|${vb.key}`, () => vb.bars.map(toBar), (b) => ({ ...runVolumeDrift(b, p), best: S.opt ? vdOptimize(b, S.pBase, S.pStep, S.mBase, S.mStep, S.minTrades) : undefined }), (r, _, li) => {
      const t = r.trades[r.trades.length - 1];
      if (S.alerts && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: vdAlertText(t, app.feed?.symbol ?? '', fmtP) + dirSuffix(dirOf(ID), t) });
    });
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      curve(g, tr, w, res.proj, 'rgba(158,158,158,0.6)');
      for (const d of [1, -1]) curve(g, tr, w, res.trail.map((v, i) => (i >= w.i0 && i <= w.i1 && res.dir[i] === d ? v : NaN)), d === 1 ? S.cBull : S.cBear, 2);
      const last = res.trades[res.trades.length - 1];
      if (last && S.boxes && !dirFlipped(ID)) {
        const x0 = w.X(last.i), x1 = w.X(last.exitI ?? bars.length - 1) + w.bw / 2;
        zone(g, tr, x0, x1, Math.max(last.entry, last.target), Math.min(last.entry, last.target), S.cBull, 0.15, 1);
        zone(g, tr, x0, x1, Math.max(last.entry, last.stop), Math.min(last.entry, last.stop), S.cBear, 0.15, 1);
      }
      for (const t of res.trades) {
        const col = t.dir === 1 ? S.cBull : S.cBear;
        if (w.inView(t.i)) tag(g, w.X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, t.dir === 1 ? 'BUY' : 'SELL', col);
        if (t.exitI !== undefined && w.inView(t.exitI) && !dirFlipped(ID)) note(g, t.win ? 'TP hit' : 'SL hit', w.X(t.exitI), tr.pToY(t.win ? t.target : t.stop), t.win ? S.cBull : S.cBear, 'center', t.win === (t.dir === 1) ? 1 : -1);
      }
    });
    if (S.opt) {
      const { wins, total } = res.flips;
      const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
      drawTable(g, tr, ID, 'BEST OF 144 (HINDSIGHT)', [
        ['This level\'s flips', total ? `${pct(wins / total)} of ${total}` : 'n/a'],
        ['Best win rate', res.best ? `${pct(res.best.win)} of ${res.best.total}` : 'n/a'],
        ['Its period / mult', res.best ? `${res.best.period} / ${res.best.mult.toFixed(2)}` : 'n/a'],
      ]);
    }
    if (S.tfs) {
      const end = bars[bars.length - 1].t + (app.cfg.timeframeMs || 60_000);
      drawTable(g, tr, `${ID}-tf`, 'TIMEFRAMES', TFS.map(([name, tf]): [string, string, string] => {
        const h = higher(tf, end);
        if (typeof h === 'string') return [name, h, '#9e9e9e'];
        if (!trends.has(h)) {
          if (trends.size > 40) trends.clear();
          trends.set(h, vdTrend(h));
        }
        const v = trends.get(h);
        return v ? [name, `${v.up ? 'Bull' : 'Bear'} · ${v.strength} · ${v.trending ? 'Trending' : 'Ranging'}`, v.up ? S.cBull : S.cBear] : [name, 'n/a', '#9e9e9e'];
      }));
    }
    drawPerfPanel(g, tr, ID, 'VOLUME DRIFT', perfOf(res, () => res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.target, t.exitI)) },
      visible: () => S.enabled,
    });
  };
}
