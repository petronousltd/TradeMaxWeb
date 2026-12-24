/**
 * Five Forces on the chart — Indicators & Strategies → Reversal & momentum. Draws `runForcesPanel` of src/indicators/fiveForces.ts (the user's Pine script "Five Forces: Structure, S/R, Momentum, Volume, CET").
 *
 * Usage (main.ts): mountForcesPanel({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { FP_DEFAULTS, type FpParams, type FpResult, runForcesPanel } from '../indicators/fiveForces';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';
import type { ChartView } from './chart';
import { alpha, chartTool, curve, dotAt, drawNotice, drawTable, hLine, inPlot, paintBar, pick, ribbon, toBar, toolCache, type ToolGroups, viewOf } from './chartTool';

const ID = 'five-forces';
export type FpUi = FpParams & Record<'swingsOn' | 'band' | 'rsiOn' | 'candles' | 'table', boolean> & { enabled: boolean; src: VolumeSource; custom: string; fill: number; cBull: string; cBear: string };
export const FP_UI: FpUi = { ...FP_DEFAULTS, enabled: false, swingsOn: true, band: true, rsiOn: true, candles: true, table: true, src: 'auto', custom: 'binance:XAUUSDT', fill: 10, cBull: '#009688', cBear: '#ff7f50' };
export const FP_GROUPS: ToolGroups<FpUi> = [
  ['Structure', [{ k: 'swingsOn', label: 'Show', type: 'check' }, { k: 'left', label: 'New extreme of bars', num: [1, 50, 1] }, { k: 'right', label: 'beyond the bar', num: [1, 50, 1] }]],
  ['Support and resistance', [{ k: 'band', label: 'Show', type: 'check' }, { k: 'look', label: 'Bars', num: [20, 500, 1] }, { k: 'fill', label: 'Fill %', num: [0, 100, 1] }]],
  ['Momentum', [{ k: 'rsiOn', label: 'RSI strip', type: 'check' }, { k: 'rsi', label: 'Length', num: [5, 100, 1] }, { k: 'hot', label: 'Overbought', num: [50, 95, 1] }, { k: 'cold', label: 'Oversold', num: [5, 50, 1] }]],
  ['Volume and compression', [{ k: 'candles', label: 'Colour candles', type: 'check' }, { k: 'vol', label: 'Volume average', num: [5, 200, 1] }, { k: 'atr', label: 'ATR length', num: [5, 100, 1] }, { k: 'ratio', label: 'Compression below', num: [0.1, 1, 0.05] }, { k: 'src', label: 'Volume source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Table and colours', [{ k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }]],
];

export function mountForcesPanel(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<FpUi>({
    app, id: ID, name: 'Five Forces', icon: '🖐️', defaults: FP_UI, groups: FP_GROUPS,
    tip: 'structure, support / resistance, momentum, volume and compression in one table.',
    note: 'The dots are new highs and lows of the last few bars, seen at once; they are not confirmed swings. The RSI has its own strip at the bottom of the chart, since your script drew it at a price of about 100 to 200. Marks only, no entries. Closed bars only.',
  });
  const volume = chartVolume(app);
  const run = toolCache<FpResult>(app);
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    const vb = volume(S.src, S.custom);
    if (vb?.note) drawNotice(g, tr, ID, `Five Forces: ${vb.note}`);
    if (!vb?.bars.length) return;
    const p = pick<FpParams>(S, FP_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.map(toBar), (b) => runForcesPanel(b, p), () => undefined);
    const li = bars.length - 1;
    const last = res.swings[res.swings.length - 1];
    const sw = last?.i === li ? last.dir : 0;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.band) {
        ribbon(g, tr, w, res.hi, res.lo, () => S.cBull, S.fill / 100, 0, 0, 0);
        curve(g, tr, w, res.hi, S.cBull);
        curve(g, tr, w, res.lo, S.cBear);
        curve(g, tr, w, res.hi.map((v, i) => (v + res.lo[i]) / 2), 'rgba(158,158,158,0.5)');
      }
      if (S.candles) for (let i = w.i0; i <= w.i1; i++) paintBar(g, tr, bars[i], alpha(bars[i].c > bars[i].o ? S.cBull : S.cBear, 0.7));
      if (S.swingsOn) {
        for (const q of res.swings) dotAt(g, tr, w, bars, q.i, q.dir === 1 ? -1 : 1, q.dir === 1 ? S.cBull : S.cBear, 5, 2);
        for (const d of [1, -1]) {
          const q = res.swings.filter((x) => x.dir === d).pop();
          if (q) hLine(g, tr, w.X(q.i), w.X(li), q.p, alpha(d === 1 ? S.cBull : S.cBear, 0.5));
        }
      }
      if (S.rsiOn) {
        const bottom = tr.priceBottom - 4, tall = 60;
        const y = (v: number) => bottom - (v / 100) * tall;
        g.fillStyle = 'rgba(0,0,0,0.35)';
        g.fillRect(0, bottom - tall, tr.plotRight, tall);
        g.lineWidth = 1;
        for (const [v, c] of [[S.hot, 'rgba(255,82,82,0.5)'], [S.cold, 'rgba(76,175,80,0.5)']] as const) {
          g.strokeStyle = c;
          g.beginPath();
          g.moveTo(0, y(v));
          g.lineTo(tr.plotRight, y(v));
          g.stroke();
        }
        g.strokeStyle = '#64b5f6';
        g.beginPath();
        for (let i = w.i0; i <= w.i1; i++) if (Number.isFinite(res.rsi[i])) g.lineTo(w.X(i), y(res.rsi[i]));
        g.stroke();
      }
    });
    if (S.table) {
      const r = res.rsi[li], v = res.relVol[li], k = res.heat[li];
      const grey = '#b8bcc8';
      drawTable(g, tr, ID, 'FIVE FORCES', [
        ['Structure', sw === 1 ? 'New high' : sw === -1 ? 'New low' : '=', sw === 1 ? S.cBull : sw === -1 ? S.cBear : grey],
        ['Momentum', `${r >= S.hot ? 'Overbought' : r <= S.cold ? 'Oversold' : 'Neutral'} ${r.toFixed(0)}`, r >= S.hot ? S.cBear : r <= S.cold ? S.cBull : grey],
        ['Volume', Number.isFinite(v) ? `${v > 1.2 ? 'High' : v < 0.8 ? 'Low' : 'Average'} ${v.toFixed(2)}x` : 'n/a', v > 1.2 ? S.cBull : v < 0.8 ? S.cBear : grey],
        ['Compression', `${k < S.ratio ? 'Compressed' : k > 1 / S.ratio ? 'Expanding' : 'Trend'} ${k.toFixed(2)}`, k > 1 / S.ratio ? S.cBull : k < S.ratio ? grey : '#ff9800'],
      ]);
    }
  };
}
