/**
 * Neural Kernel Bands on the chart — Indicators & Strategies → Flow & Reversal. Draws src/indicators/neuralKernel.ts (the
 * user's Pine script): bands, single line or trail, Buy / Sell flips, divergences and bandwidth jumps, with the record of
 * the flips in the shared performance panel.
 *
 * Usage (main.ts): mountNeuralKernel({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { NK_DEFAULTS, type NkParams, type NkResult, type NkTrade, runNeuralKernel } from '../indicators/neuralKernel';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, closedBars, inPlot, liveBarGate, paintBar, tag, type ToolGroups } from './chartTool';
import { dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';
import { marketKey } from './sourceCandles';

const ID = 'neural-kernel';
export type NkUi = NkParams & { enabled: boolean; mode: 'bands' | 'line' | 'trail'; cBull: string; cBear: string; cFlat: string } & Record<'fill' | 'candles' | 'pulse' | 'divs' | 'jumps' | 'aFlip' | 'aDiv' | 'aJump', boolean>;
export const NK_UI: NkUi = { ...NK_DEFAULTS, enabled: false, mode: 'bands', fill: true, candles: false, pulse: true, divs: true, jumps: true, aFlip: true, aDiv: true, aJump: false, cBull: '#2dd4bf', cBear: '#fb7185', cFlat: '#94a3b8' };
const same = <T extends string>(...v: T[]) => v.map((x) => [x, x] as const);
export const NK_GROUPS: ToolGroups<NkUi> = [
  ['Kernel', [{ k: 'kernel', label: 'Type', options: same('Gaussian', 'Epanechnikov', 'Tricube') }, { k: 'look', label: 'Window', num: [10, 300, 1] }, { k: 'h', label: 'Bandwidth', num: [1, 100, 0.5] }, { k: 'src', label: 'Source', options: same('close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4') }]],
  ['Adaptive bandwidth', [{ k: 'atrLen', label: 'ATR length', num: [1, 500, 1] }, { k: 'atrFactor', label: 'ATR scale', num: [0, 200, 0.5] }, { k: 'jump', label: 'Jump alert fraction', num: [0.01, 2, 0.01] }]],
  ['Bands', [{ k: 'sigLen', label: 'Deviation length', num: [10, 1000, 1] }, { k: 'sigSmooth', label: 'Smoothing', num: [1, 500, 1] }, { k: 'mult', label: 'Multiplier', num: [0.1, 10, 0.1] }]],
  ['Divergence', [{ k: 'divLook', label: 'Lookback', num: [5, 100, 1] }, { k: 'divFrac', label: 'Min slope (× ATR)', num: [0.01, 2, 0.01] }, { k: 'divCool', label: 'Cooldown bars', num: [1, 1000, 1] }]],
  ['Record and alerts', [{ k: 'sl', label: 'Stop (× ATR)', num: [0.1, 50, 0.1] }, { k: 'tp', label: 'Target (× ATR)', num: [0.1, 100, 0.1] }, { k: 'aFlip', label: 'Alert on flips', type: 'check' }, { k: 'aDiv', label: 'on divergences', type: 'check' }, { k: 'aJump', label: 'on bandwidth jumps', type: 'check' }]],
  ['Show', [{ k: 'mode', label: 'Display', options: [['bands', 'Bands'], ['line', 'Single line'], ['trail', 'Trail']] }, { k: 'fill', label: 'Band fill', type: 'check' }, { k: 'candles', label: 'Colour bars by state', type: 'check' }, { k: 'pulse', label: 'Trail pulse', type: 'check' }, { k: 'divs', label: 'Divergences', type: 'check' }, { k: 'jumps', label: 'Bandwidth jumps', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cFlat', label: 'Neutral', type: 'color' }]],
];
export const nkAlertText = (t: NkTrade, sym: string, f: (v: number) => string): string =>
  `Neural Kernel Bands · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP ${f(t.target)} · state flipped ${t.dir === 1 ? 'bullish' : 'bearish'}`;
const PARAMS = Object.keys(NK_DEFAULTS) as Array<keyof NkParams>;

export function mountNeuralKernel(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<NkUi>({
    app, id: ID, name: 'Neural Kernel Bands', icon: '🧠', defaults: NK_UI, groups: NK_GROUPS, perf: true,
    tip: 'kernel average with deviation bands, flips and divergences.',
    note: 'A close outside a band flips the state; it stays until a close outside the opposite band. The average only looks back, so it does not repaint. It is a weighted average, not a trained neural network. Your script has no exits: the record closes a flip at the stop or target below or at the opposite flip. No spread or commission; nothing is traded, not advice.',
  });
  const newBar = liveBarGate(app);
  let fmtP = String as (v: number) => string;
  let cache: { key: string; bars: Bar[]; res: NkResult } | undefined;
  const state = () => {
    const cb = closedBars(app);
    if (!cb) return undefined;
    const key = `${PARAMS.map((k) => S[k]).join()}|${cb.key}`;
    if (cache?.key !== key) {
      const bars = cb.bars();
      const res = runNeuralKernel(bars, Object.fromEntries(PARAMS.map((k) => [k, S[k]])) as unknown as NkParams);
      cache = { key, bars, res };
      const li = bars.length - 1;
      if (newBar(marketKey(app), bars[li].t)) {
        const sym = app.feed?.symbol ?? '';
        const t = res.trades[res.trades.length - 1], d = res.divs[res.divs.length - 1];
        if (S.aFlip && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: nkAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
        if (S.aDiv && d?.i === li) app.pushEvent({ ts: Date.now(), level: 'info', text: `Neural Kernel Bands · ${d.dir === 1 ? 'bullish' : 'bearish'} divergence · ${sym} at ${fmtP(bars[li].c)}` });
        if (S.aJump && res.jumps[res.jumps.length - 1] === li) app.pushEvent({ ts: Date.now(), level: 'info', text: `Neural Kernel Bands · bandwidth jump · ${sym}: volatility changed sharply` });
      }
    }
    return cache;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cs = state();
    if (!cs) return;
    const { bars, res } = cs;
    inPlot(g, tr, () => draw(g, tr, bars, res));
    drawPerfPanel(g, tr, ID, 'NEURAL KERNEL', perfOf(res, () => res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.target, t.exitI, t.timed)) },
      visible: () => S.enabled,
    });
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: Bar[], res: NkResult) => {
    const bw = tr.barW ?? 8;
    const i0 = Math.max(1, Math.floor(tr.first) - 1), i1 = Math.min(bars.length - 1, Math.ceil(tr.last) + 1);
    const X = (i: number) => tr.tsToX(bars[i].t) + bw / 2;
    const col = (i: number) => (res.state[i] === 1 ? S.cBull : res.state[i] === -1 ? S.cBear : S.cFlat);
    // Each step keeps its own colour, so line and fill change exactly where the state does.
    const curve = (v: (i: number) => number, colour: (i: number) => string, w: number) => {
      g.lineWidth = w;
      for (let i = i0; i <= i1; i++) {
        const a = v(i - 1), z = v(i);
        if (!Number.isFinite(a) || !Number.isFinite(z)) continue;
        g.strokeStyle = colour(i);
        g.beginPath();
        g.moveTo(X(i - 1), tr.pToY(a));
        g.lineTo(X(i), tr.pToY(z));
        g.stroke();
      }
    };
    const fill = (a: number[], z: number[], colour: (i: number) => string) => {
      for (let i = i0; i <= i1; i++) {
        if (![a[i - 1], z[i - 1], a[i], z[i]].every(Number.isFinite)) continue;
        g.fillStyle = colour(i);
        g.beginPath();
        g.moveTo(X(i - 1), tr.pToY(a[i - 1]));
        g.lineTo(X(i), tr.pToY(a[i]));
        g.lineTo(X(i), tr.pToY(z[i]));
        g.lineTo(X(i - 1), tr.pToY(z[i - 1]));
        g.fill();
      }
    };
    if (S.candles) for (let i = i0; i <= i1; i++) paintBar(g, tr, bars[i], col(i));
    if (S.mode === 'bands') {
      if (S.fill) fill(res.upper, res.lower, () => alpha(S.cFlat, 0.1));
      curve((i) => res.upper[i], () => alpha(S.cBull, 0.6), 1);
      curve((i) => res.lower[i], () => alpha(S.cBear, 0.6), 1);
    } else if (S.mode === 'line') fill(res.src, res.mid, (i) => alpha(col(i), 0.15));
    if (S.mode === 'trail') {
      const level = (i: number) => (res.state[i] === 1 ? res.lower[i] : res.state[i] === -1 ? res.upper[i] : res.mid[i]);
      // No joining line where the trail changes side.
      curve((i) => level(i), (i) => (res.state[i] !== res.state[i - 1] ? 'transparent' : alpha(col(i), S.pulse ? 0.5 - 0.3 * Math.sin(i * 0.15) : 0.3)), 3);
    } else curve((i) => res.mid[i], col, 2);
    if (S.divs)
      for (const d of res.divs)
        if (d.i >= i0 && d.i <= i1) tag(g, X(d.i), tr.pToY(d.dir === 1 ? bars[d.i].l : bars[d.i].h) + d.dir * 30, 'Div', alpha(d.dir === 1 ? S.cBull : S.cBear, 0.6));
    for (const t of res.trades)
      if (t.i >= i0 && t.i <= i1) tag(g, X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, t.dir === 1 ? 'Buy' : 'Sell', t.dir === 1 ? S.cBull : S.cBear);
    if (S.jumps) {
      g.fillStyle = '#ffeb3b';
      for (const i of res.jumps) {
        if (i < i0 || i > i1) continue;
        g.beginPath();
        g.arc(X(i), (tr.priceTop ?? 0) + 8, 2.5, 0, Math.PI * 2);
        g.fill();
      }
    }
  };
}
