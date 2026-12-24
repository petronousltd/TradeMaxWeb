/**
 * CRT Blueprint on the chart — Indicators & Strategies → ICT / SMC → CRT. Draws src/indicators/crtBlueprint.ts (the user's
 * Pine script): the last closed higher-timeframe candle's range, BULL / BEAR entries after a sweep, and the newest
 * trade's stop and targets. Record and With / Opposite / Mirror in the shared performance panel.
 *
 * Usage (main.ts): mountCrtBlueprint({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { CRTB_DEFAULTS, type CrtbParams, type CrtbResult, type CrtbTrade, runCrtBlueprint } from '../indicators/crtBlueprint';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, closedBars, drawNotice, drawTable, HTF_OPTIONS, inPlot, liveBarGate, tag, type ToolGroups } from './chartTool';
import { dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';
import { marketKey } from './sourceCandles';

const ID = 'crt-blueprint';
export type CrtbUi = CrtbParams & { enabled: boolean; history: number; cBull: string; cBear: string } & Record<'mid' | 'clean' | 'safe' | 'dash' | 'alerts', boolean>;
export const CRTB_UI: CrtbUi = { ...CRTB_DEFAULTS, enabled: false, history: 6, mid: true, clean: false, safe: false, dash: true, alerts: true, cBull: '#00c896', cBear: '#ff4d6d' };
export const CRTB_GROUPS: ToolGroups<CrtbUi> = [
  ['Rules', [{ k: 'htf', label: 'Higher timeframe', options: HTF_OPTIONS }, { k: 'rr1', label: 'TP1 (R)', num: [0.1, 50, 0.1] }, { k: 'rr2', label: 'TP2 (R)', num: [0.1, 50, 0.1] }, { k: 'alerts', label: 'Alert on entries', type: 'check' }]],
  ['Show', [{ k: 'history', label: 'Range boxes', num: [1, 30, 1] }, { k: 'mid', label: '50% level', type: 'check' }, { k: 'clean', label: 'Hide box text', type: 'check' }, { k: 'safe', label: 'Creator mode (neutral labels)', type: 'check' }, { k: 'dash', label: 'Status table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }]],
];
export const crtbAlertText = (t: CrtbTrade, sym: string, htf: string, f: (v: number) => string): string =>
  `CRT Blueprint · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP1 ${f(t.tp1)} · TP2 ${f(t.tp2)} · range ${htf}`;

export function mountCrtBlueprint(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<CrtbUi>({
    app, id: ID, name: 'CRT Blueprint', icon: '📐', defaults: CRTB_UI, groups: CRTB_GROUPS, perf: true,
    tip: 'sweep of the last higher-timeframe candle and a close back inside, with stop and targets.',
    note: 'The range is the last closed higher-timeframe candle. A bar that trades beyond one side and closes back inside is the sweep; the next close still inside is the entry, with the stop at the sweep\'s extreme. The record follows each entry to TP2 or the stop, with no spread or commission. Closed bars only; nothing is traded, not advice.',
  });
  const newBar = liveBarGate(app);
  let fmtP = String as (v: number) => string;
  let cache: { key: string; bars: Bar[]; res: CrtbResult } | undefined;
  const htfName = () => String(HTF_OPTIONS.find(([v]) => v === S.htf)?.[1]);
  const state = () => {
    const cb = closedBars(app);
    if (!cb) return undefined;
    const p: CrtbParams = { htf: S.htf, rr1: S.rr1, rr2: S.rr2 };
    const key = `${JSON.stringify(p)}|${cb.key}`;
    if (cache?.key !== key) {
      const bars = cb.bars();
      cache = { key, bars, res: runCrtBlueprint(bars, p, app.cfg.timeframeMs || 60_000) };
      const t = cache.res.trades[cache.res.trades.length - 1];
      if (newBar(marketKey(app), bars[bars.length - 1].t) && S.alerts && t?.i === bars.length - 1)
        app.pushEvent({ ts: Date.now(), level: 'signal', text: crtbAlertText(t, app.feed?.symbol ?? '', htfName(), fmtP) + dirSuffix(dirOf(ID), { ...t, target: t.tp2 }) });
    }
    return cache;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    if (S.htf <= (app.cfg.timeframeMs || 60_000)) return drawNotice(g, tr, ID, 'CRT Blueprint: pick a higher timeframe above the chart\'s');
    const cs = state();
    if (!cs) return;
    const { bars, res } = cs;
    inPlot(g, tr, () => draw(g, tr, bars, res));
    const last = res.trades[res.trades.length - 1];
    const live = last && last.exitI === undefined;
    if (S.dash) {
      const [bull, bear, t1, t2] = S.safe ? ['▲', '▼', 'Target', 'Bonus'] : ['BULL', 'BEAR', 'TP1', 'TP2'];
      const hit = (x: boolean | undefined): [string, string] => (!last ? ['–', '#9e9e9e'] : x ? ['Hit', S.cBull] : live ? ['Pending', '#9e9e9e'] : ['Missed', '#9e9e9e']);
      drawTable(g, tr, ID, 'CRT BLUEPRINT', [
        ['HTF', htfName()],
        ['Status', live ? (last.dir === 1 ? bull : bear) : 'Waiting', live ? (last.dir === 1 ? S.cBull : S.cBear) : '#9e9e9e'],
        [t1, ...hit(last?.hit1)],
        [t2, ...hit(last?.win)],
      ]);
    }
    const hits = res.trades.filter((t) => t.hit1).length;
    const judged = res.trades.filter((t) => t.hit1 || t.exitI !== undefined).length;
    drawPerfPanel(g, tr, ID, 'CRT BLUEPRINT', perfOf(res, () => res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.tp2, t.exitI)) },
      extra: [['TP1 REACHED', judged ? `${Math.round((hits / judged) * 100)}%` : '–']],
      visible: () => S.enabled,
    });
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: Bar[], res: CrtbResult) => {
    const bw = tr.barW ?? 8;
    const X = (i: number) => tr.tsToX(bars[i].t);
    const line = (x0: number, x1: number, p: number, col: string, dash: number[] = [], w = 1) => {
      const y = Math.round(tr.pToY(p)) + 0.5;
      g.strokeStyle = col;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
    };
    res.ranges.forEach((q, k) => {
      if (q.to < tr.first - 1 || q.from > tr.last + 1) return;
      const now = k === res.ranges.length - 1;
      const x0 = X(q.from), x1 = X(q.to) + bw * (now ? 2 : 1);
      if (k >= res.ranges.length - S.history) {
        const y = tr.pToY(q.hi);
        g.fillStyle = 'rgba(154,165,177,0.12)';
        g.fillRect(x0, y, x1 - x0, tr.pToY(q.lo) - y);
        if (!S.clean) {
          g.font = '600 9px system-ui, sans-serif';
          g.textAlign = 'left';
          g.textBaseline = 'bottom';
          g.fillStyle = '#9aa5b1';
          g.fillText(S.safe ? '▲▼' : 'CRT', x0 + 2, y - 2);
        }
      }
      line(x0, x1, q.hi, S.cBear);
      line(x0, x1, q.lo, S.cBull);
      if (S.mid) line(x0, x1, (q.hi + q.lo) / 2, 'rgba(123,135,148,0.6)');
    });
    for (const t of res.trades) {
      if (t.i < tr.first - 1 || t.i > tr.last + 1) continue;
      const up = t.dir === 1;
      tag(g, X(t.i) + bw / 2, tr.pToY(up ? bars[t.i].l : bars[t.i].h) + t.dir * 14, S.safe ? (up ? '▲' : '▼') : up ? 'BULL' : 'BEAR', up ? S.cBull : S.cBear);
    }
    const t = res.trades[res.trades.length - 1];
    if (t && !dirFlipped(ID)) {
      const x0 = X(t.i) + bw / 2, x1 = x0 + bw * 20, col = t.dir === 1 ? S.cBull : S.cBear;
      line(x0, x1, t.stop, '#ff5252');
      line(x0, x1, t.tp1, col, [6, 4]);
      line(x0, x1, t.tp2, col, [2, 3]);
      g.font = '600 10px system-ui, sans-serif';
      g.textAlign = 'left';
      g.textBaseline = 'middle';
      const labels: Array<[string, number, string]> = [['SL', t.stop, '#ff5252'], [S.safe ? 'Target' : 'TP1', t.tp1, col], [S.safe ? 'Bonus' : 'TP2', t.tp2, col]];
      for (const [txt, p, c] of labels) {
        g.fillStyle = alpha(c, 1);
        g.fillText(txt, Math.min(x1 + 4, tr.plotRight - 40), tr.pToY(p));
      }
    }
    g.setLineDash([]);
  };
}
