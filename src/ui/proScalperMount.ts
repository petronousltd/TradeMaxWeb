/**
 * Pro Scalper on the chart — Indicators & Strategies → Flow & Reversal. Draws src/indicators/proScalper.ts (the user's
 * Pine script): the Kalman supertrend with B / S, the VWMA zones, R reversals and × take-profit marks, with the record of
 * the B / S signals in the shared performance panel.
 *
 * Usage (main.ts): mountProScalper({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { PS_DEFAULTS, type PsParams, type PsResult, type PsTrade, runProScalper } from '../indicators/proScalper';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, closedBars, inPlot, liveBarGate, tag, type ToolGroups } from './chartTool';
import { dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';
import { marketKey } from './sourceCandles';

const ID = 'pro-scalper';
export type PsUi = PsParams & { enabled: boolean; cBull: string; cBear: string; cBand: string } & Record<'zones' | 'revs' | 'revLines' | 'tps' | 'aSig' | 'aTp' | 'aRev', boolean>;
export const PS_UI: PsUi = { ...PS_DEFAULTS, enabled: false, zones: true, revs: true, revLines: true, tps: true, aSig: true, aTp: true, aRev: false, cBull: '#00c896', cBear: '#ff4d6d', cBand: '#787b86' };
export const PS_GROUPS: ToolGroups<PsUi> = [
  ['Kalman supertrend', [{ k: 'gain', label: 'Kalman gain', num: [0.01, 1, 0.01] }, { k: 'noise', label: 'Process noise', num: [0.01, 5, 0.01] }, { k: 'atrLen', label: 'ATR length', num: [1, 200, 1] }, { k: 'atrMult', label: 'ATR multiplier', num: [0.1, 50, 0.1] }]],
  ['VWMA zones', [{ k: 'vwmaLen', label: 'VWMA length', num: [1, 500, 1] }, { k: 'look', label: 'High / low lookback', num: [1, 500, 1] }, { k: 'upMult', label: 'Upper multiplier', num: [0.1, 20, 0.1] }, { k: 'dnMult', label: 'Lower multiplier', num: [0.1, 20, 0.1] }]],
  ['Alerts', [{ k: 'aSig', label: 'B / S signals', type: 'check' }, { k: 'aTp', label: 'Take profit', type: 'check' }, { k: 'aRev', label: 'Reversals', type: 'check' }]],
  ['Show', [{ k: 'zones', label: 'Zones', type: 'check' }, { k: 'revs', label: 'R marks', type: 'check' }, { k: 'revLines', label: 'Reversal lines', type: 'check' }, { k: 'tps', label: 'Take-profit ×', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cBand', label: 'Bands', type: 'color' }]],
];
export const psAlertText = (t: PsTrade, sym: string, f: (v: number) => string): string =>
  `Pro Scalper · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · supertrend turned ${t.dir === 1 ? 'up' : 'down'}`;
const PARAMS = Object.keys(PS_DEFAULTS) as Array<keyof PsParams>;

export function mountProScalper(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<PsUi>({
    app, id: ID, name: 'Pro Scalper', icon: '🎯', defaults: PS_UI, groups: PS_GROUPS, perf: true,
    tip: 'Kalman supertrend B / S signals, VWMA overbought / oversold zones, reversals and take-profit marks.',
    note: 'B / S = the supertrend line flips. R = a close back out of a zone after a touch. × = the trade made a new extreme inside the zone. Your script has no stop: the record takes the supertrend line at the entry as the stop, and closes a trade there, at the close of its × bar, or at the opposite signal. No spread or commission in it. On feeds without real volume the VWMA is a plain average, as in the script. Closed bars only; nothing is traded, not advice.',
  });
  const newBar = liveBarGate(app);
  let fmtP = String as (v: number) => string;
  let cache: { key: string; bars: Bar[]; res: PsResult } | undefined;
  const state = () => {
    const cb = closedBars(app);
    if (!cb) return undefined;
    const key = `${PARAMS.map((k) => S[k]).join()}|${cb.key}`;
    if (cache?.key !== key) {
      const bars = cb.bars();
      const res = runProScalper(bars, Object.fromEntries(PARAMS.map((k) => [k, S[k]])) as unknown as PsParams);
      cache = { key, bars, res };
      const li = bars.length - 1;
      if (newBar(marketKey(app), bars[li].t)) {
        const sym = app.feed?.symbol ?? '';
        const info = (text: string) => app.pushEvent({ ts: Date.now(), level: 'info', text: `Pro Scalper · ${text} · ${sym} at ${fmtP(bars[li].c)}` });
        const t = res.trades[res.trades.length - 1], r = res.revs[res.revs.length - 1];
        if (S.aSig && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: psAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
        if (S.aTp && t?.tpI === li) info(`take-profit mark for the ${t.dir === 1 ? 'long' : 'short'}`);
        if (S.aRev && r?.i === li) info(`possible reversal ${r.dir === 1 ? 'up' : 'down'}`);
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
    drawPerfPanel(g, tr, ID, 'PRO SCALPER', perfOf(res, () => res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, undefined, t.exitI, t.timed)) },
      visible: () => S.enabled,
    });
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: Bar[], res: PsResult) => {
    const bw = tr.barW ?? 8;
    const i0 = Math.max(0, Math.floor(tr.first) - 1), i1 = Math.min(bars.length - 1, Math.ceil(tr.last) + 1);
    const X = (i: number) => tr.tsToX(bars[i].t) + bw / 2;
    const inView = (i: number) => i >= i0 && i <= i1;
    const path = (v: number[], a: number, z: number, back = false) => {
      for (let k = 0; k <= z - a; k++) {
        const i = back ? z - k : a + k;
        if (k || back) g.lineTo(X(i), tr.pToY(v[i]));
        else g.moveTo(X(i), tr.pToY(v[i]));
      }
    };
    if (S.zones) {
      let a = i0;
      while (a <= i1 && !Number.isFinite(res.upper[a])) a++;
      if (a < i1) {
        for (const [v, col] of [[res.upper, S.cBear], [res.lower, S.cBull]] as const) {
          g.beginPath();
          path(v, a, i1);
          path(res.mid, a, i1, true);
          g.closePath();
          g.fillStyle = alpha(col, 0.15);
          g.fill();
        }
        g.lineWidth = 1;
        for (const [v, col] of [[res.upper, S.cBand], [res.mid, alpha(S.cBand, 0.6)], [res.lower, S.cBand]] as const) {
          g.strokeStyle = col;
          g.beginPath();
          path(v, a, i1);
          g.stroke();
        }
      }
    }
    if (S.revLines) {
      g.lineWidth = 1;
      g.setLineDash([2, 3]);
      for (const r of res.revs) {
        if (!inView(r.i)) continue;
        g.strokeStyle = alpha(r.dir === 1 ? S.cBull : S.cBear, 0.6);
        g.beginPath();
        g.moveTo(X(r.i), tr.priceTop ?? 0);
        g.lineTo(X(r.i), tr.priceBottom);
        g.stroke();
      }
      g.setLineDash([]);
    }
    // The supertrend, one piece per trend.
    g.lineWidth = 2;
    for (let i = i0; i <= i1; ) {
      let z = i;
      while (z < i1 && res.dir[z + 1] === res.dir[i]) z++;
      let a = i;
      while (a < z && !Number.isFinite(res.line[a])) a++;
      g.strokeStyle = res.dir[i] === 1 ? S.cBull : S.cBear;
      g.beginPath();
      path(res.line, a, z);
      g.stroke();
      i = z + 1;
    }
    const at = (i: number, dir: 1 | -1, off: number) => tr.pToY(dir === 1 ? bars[i].l : bars[i].h) + dir * off;
    if (S.revs) for (const r of res.revs) if (inView(r.i)) tag(g, X(r.i), at(r.i, r.dir, 14), 'R', alpha(r.dir === 1 ? S.cBull : S.cBear, 0.7));
    for (const t of res.trades) {
      const col = t.dir === 1 ? S.cBull : S.cBear;
      if (inView(t.i)) tag(g, X(t.i), at(t.i, t.dir, 30), t.dir === 1 ? 'B' : 'S', col);
      if (!S.tps || t.tpI === undefined || !inView(t.tpI)) continue;
      const x = X(t.tpI), y = at(t.tpI, t.dir === 1 ? -1 : 1, 8);
      g.strokeStyle = col;
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(x - 4, y - 4);
      g.lineTo(x + 4, y + 4);
      g.moveTo(x + 4, y - 4);
      g.lineTo(x - 4, y + 4);
      g.stroke();
    }
  };
}
