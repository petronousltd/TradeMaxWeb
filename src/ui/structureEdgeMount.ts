/**
 * Structure Edge on the chart — Indicators & Strategies → Structure & Levels. Draws src/indicators/structureEdge.ts (the
 * user's Pine script): trend band, structure-coloured candles, BOS / CHOCH, scored BUY / SELL, order blocks and the
 * dashboard, with the record of the signals in the shared performance panel.
 *
 * Usage (main.ts): mountStructureEdge({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { nyOffsetMs } from '../indicators/ebpSuite';
import { runStructureEdge, SE_DEFAULTS, type SeParams, type SeResult, type SeTrade } from '../indicators/structureEdge';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, closedBars, drawTable, HTF_OPTIONS, inPlot, liveBarGate, paintBar, tag, type ToolGroups } from './chartTool';
import { dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';
import { marketKey } from './sourceCandles';

const ID = 'structure-edge';
export type SeUi = SeParams & { enabled: boolean; lines: number; cBull: string; cBear: string; cUp: string; cDn: string; cBand: string } & Record<'band' | 'candles' | 'bos' | 'cont' | 'ob' | 'dash' | 'aSig' | 'aCont', boolean>;
export const SE_UI: SeUi = { ...SE_DEFAULTS, enabled: false, lines: 3, band: true, candles: true, bos: true, cont: true, ob: true, dash: true, aSig: true, aCont: false, cBull: '#1fc989', cBear: '#ff4d6d', cUp: '#ff9f43', cDn: '#a66bff', cBand: '#4f8cff' };
export const SE_GROUPS: ToolGroups<SeUi> = [
  ['Structure and band', [{ k: 'pivot', label: 'Pivot bars', num: [2, 20, 1] }, { k: 'wmaLen', label: 'WMA length', num: [5, 500, 1] }, { k: 'atrLen', label: 'ATR length', num: [5, 200, 1] }, { k: 'atrMult', label: 'Band (× ATR)', num: [0.5, 20, 0.1] }]],
  ['Score and filters', [{ k: 'minScore', label: 'Min score', num: [0, 10, 0.5] }, { k: 'useHtf', label: 'Higher timeframe must agree', type: 'check' }, { k: 'htf', label: 'Timeframe', options: HTF_OPTIONS }, { k: 'minStrength', label: 'Min trend strength', num: [0, 10, 0.5] }, { k: 'useVol', label: 'Volatility must be', type: 'check' }, { k: 'volMin', label: 'from', num: [0, 10, 0.5] }, { k: 'volMax', label: 'to', num: [0, 10, 0.5] }]],
  ['Order blocks', [{ k: 'ob', label: 'Show', type: 'check' }, { k: 'obMax', label: 'Most per side', num: [1, 20, 1] }, { k: 'obExt', label: 'Extend (bars)', num: [5, 200, 1] }]],
  ['Record and alerts', [{ k: 'rr', label: 'Target (R, 0 = none)', num: [0, 50, 0.5] }, { k: 'aSig', label: 'Alert on BUY / SELL', type: 'check' }, { k: 'aCont', label: 'on continuations', type: 'check' }]],
  ['Show', [{ k: 'band', label: 'Trend band', type: 'check' }, { k: 'candles', label: 'Colour candles', type: 'check' }, { k: 'bos', label: 'BOS dots', type: 'check' }, { k: 'cont', label: 'Continuations', type: 'check' }, { k: 'lines', label: 'CHOCH lines', num: [0, 50, 1] }, { k: 'dash', label: 'Dashboard', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cUp', label: 'Reaction up', type: 'color' }, { k: 'cDn', label: 'Reaction down', type: 'color' }, { k: 'cBand', label: 'Band', type: 'color' }]],
];
export const seAlertText = (t: SeTrade, sym: string, f: (v: number) => string): string =>
  `Structure Edge · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)}${t.target === undefined ? '' : ` · TP ${f(t.target)}`} · score ${t.score.toFixed(1)}/10`;
const PARAMS = Object.keys(SE_DEFAULTS) as Array<keyof SeParams>;

export function mountStructureEdge(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<SeUi>({
    app, id: ID, name: 'Structure Edge', icon: '🔷', defaults: SE_UI, groups: SE_GROUPS, perf: true,
    tip: 'BOS / CHOCH with a setup score, trend band, order blocks and higher-timeframe filter.',
    note: 'BUY / SELL = a CHOCH (a close beyond the last pivot against the structure) that passes the filters with enough score. The score (0–10) grades the setup; it is not a chance of winning. ▲ ▼ = price reacting to the band inside a trend. Your script has no exits: the record uses its own risk reference, the last swing on the other side, as the stop, and ends a trade there, at the target or at the next CHOCH. No spread or commission in it. Closed bars only; nothing is traded, not advice.',
  });
  const newBar = liveBarGate(app);
  let fmtP = String as (v: number) => string;
  let cache: { key: string; bars: Bar[]; res: SeResult } | undefined;
  const state = () => {
    const cb = closedBars(app);
    if (!cb) return undefined;
    const key = `${PARAMS.map((k) => S[k]).join()}|${cb.key}`;
    if (cache?.key !== key) {
      const bars = cb.bars();
      const res = runStructureEdge(bars, Object.fromEntries(PARAMS.map((k) => [k, S[k]])) as unknown as SeParams, app.cfg.timeframeMs || 60_000);
      cache = { key, bars, res };
      const li = bars.length - 1;
      if (newBar(marketKey(app), bars[li].t)) {
        const sym = app.feed?.symbol ?? '';
        const t = res.trades[res.trades.length - 1];
        if (S.aSig && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: seAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
        if (S.aCont && res.cont[res.cont.length - 1] === li) app.pushEvent({ ts: Date.now(), level: 'info', text: `Structure Edge · ${res.now.state === 1 ? 'bullish' : 'bearish'} continuation at the band · ${sym} at ${fmtP(bars[li].c)}` });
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
    if (S.dash) {
      const n = res.now;
      const ny = new Date(bars[bars.length - 1].t + nyOffsetMs(bars[bars.length - 1].t));
      const min = ny.getUTCHours() * 60 + ny.getUTCMinutes();
      const cash = ny.getUTCDay() % 6 !== 0 && min >= 570 && min < 960;
      const num = (v: number) => (Number.isFinite(v) ? v.toFixed(1) : '–');
      const col = (v: number) => (v > 0 ? S.cBull : v < 0 ? S.cBear : '#ffffff');
      drawTable(g, tr, ID, 'STRUCTURE EDGE', [
        ['Structure', n.state === 1 ? 'Bullish' : n.state === -1 ? 'Bearish' : 'Undefined', n.state ? col(n.state) : '#9e9e9e'],
        ['Trend age (bars)', String(n.age)],
        ['Strength (0–10)', num(n.strength)],
        ['Volatility (0–10)', num(n.vol)],
        ['New York session', cash ? 'Open' : 'Off-hours'],
        ['HTF aligned', n.aligned === undefined ? 'n/a (below chart)' : n.aligned ? 'Yes' : 'No', n.aligned === undefined ? '#9e9e9e' : n.aligned ? S.cBull : S.cBear],
        ['Setup score', `${num(n.score)} / 10`, n.score >= S.minScore ? S.cBull : '#ffffff'],
        ['Change since signal', n.change === undefined ? 'n/a' : num(n.change), col(n.change ?? 0)],
      ]);
    }
    drawPerfPanel(g, tr, ID, 'STRUCTURE EDGE', perfOf(res, () => res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.target, t.exitI, t.timed)) },
      visible: () => S.enabled,
    });
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: Bar[], res: SeResult) => {
    const bw = tr.barW ?? 8;
    const i0 = Math.max(0, Math.floor(tr.first) - 1), i1 = Math.min(bars.length - 1, Math.ceil(tr.last) + 1);
    const X = (i: number) => (i < bars.length ? tr.tsToX(bars[i].t) : tr.tsToX(bars[bars.length - 1].t) + (i - bars.length + 1) * bw) + bw / 2;
    const inView = (i: number) => i >= i0 && i <= i1;
    if (S.ob)
      for (const q of res.blocks) {
        const x0 = X(q.from), x1 = X(q.to), y = tr.pToY(q.hi);
        if (x1 < 0 || x0 > tr.plotRight) continue;
        const col = q.dir === 1 ? S.cBull : S.cBear;
        g.fillStyle = alpha(col, 0.15);
        g.strokeStyle = col;
        g.lineWidth = 1;
        g.setLineDash([]);
        g.fillRect(x0, y, x1 - x0, tr.pToY(q.lo) - y);
        g.strokeRect(x0, y, x1 - x0, tr.pToY(q.lo) - y);
        g.font = '600 9px system-ui, sans-serif';
        g.textAlign = 'right';
        g.textBaseline = 'bottom';
        g.fillStyle = col;
        g.fillText(`OB ${q.size.toFixed(2)}x ATR`, Math.min(x1, tr.plotRight) - 3, y - 2);
      }
    if (S.band) {
      let a = i0;
      while (a <= i1 && !Number.isFinite(res.upper[a])) a++;
      if (a < i1) {
        const path = (v: number[]) => {
          for (let i = a; i <= i1; i++) i === a ? g.moveTo(X(i), tr.pToY(v[i])) : g.lineTo(X(i), tr.pToY(v[i]));
        };
        g.beginPath();
        path(res.upper);
        for (let i = i1; i >= a; i--) g.lineTo(X(i), tr.pToY(res.lower[i]));
        g.closePath();
        g.fillStyle = alpha(S.cBand, 0.12);
        g.fill();
        g.lineWidth = 1;
        for (const [v, col] of [[res.upper, alpha(S.cBear, 0.4)], [res.lower, alpha(S.cBull, 0.4)], [res.basis, 'rgba(158,158,158,0.7)']] as const) {
          g.strokeStyle = col;
          g.beginPath();
          path(v);
          g.stroke();
        }
      }
    }
    if (S.candles)
      for (let i = i0; i <= i1; i++) {
        const s = res.state[i];
        paintBar(g, tr, bars[i], !s ? '#9e9e9e' : res.near[i] ? (s === 1 ? S.cUp : S.cDn) : s === 1 ? S.cBull : S.cBear);
      }
    const at = (i: number, dir: number, off: number) => tr.pToY(dir === 1 ? bars[i].l : bars[i].h) + dir * off;
    for (const q of S.lines ? res.chochs.slice(-S.lines) : []) {
      if (!Number.isFinite(q.level)) continue;
      const col = q.dir === 1 ? S.cBull : S.cBear;
      const y = Math.round(tr.pToY(q.level)) + 0.5;
      g.strokeStyle = col;
      g.lineWidth = 1;
      g.setLineDash([6, 4]);
      g.beginPath();
      g.moveTo(X(q.from), y);
      g.lineTo(tr.plotRight, y);
      g.stroke();
      g.setLineDash([]);
      if (inView(q.from)) tag(g, X(q.from), y + q.dir * 12, 'CHOCH', col);
    }
    if (S.bos)
      for (const i of res.bos) {
        if (!inView(i)) continue;
        g.fillStyle = alpha(res.state[i] === 1 ? S.cBull : S.cBear, 0.6);
        g.beginPath();
        g.arc(X(i), at(i, res.state[i], 8), 3, 0, Math.PI * 2);
        g.fill();
      }
    if (S.cont)
      for (const i of res.cont) {
        if (!inView(i)) continue;
        const d = res.state[i], x = X(i), y = at(i, d, 8);
        g.fillStyle = d === 1 ? S.cUp : S.cDn;
        g.beginPath();
        g.moveTo(x, y - d * 3);
        g.lineTo(x + 3.5, y + d * 3);
        g.lineTo(x - 3.5, y + d * 3);
        g.fill();
      }
    for (const t of res.trades) if (inView(t.i)) tag(g, X(t.i), at(t.i, t.dir, 20), t.dir === 1 ? 'BUY' : 'SELL', t.dir === 1 ? S.cBull : S.cBear);
  };
}
