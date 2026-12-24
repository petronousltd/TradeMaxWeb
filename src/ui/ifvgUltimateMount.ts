/**
 * iFVG Ultimate+ on the chart — Indicators & Strategies → ICT / SMC. Draws src/indicators/ifvgUltimate.ts (the user's
 * Pine script): sweeps, waiting gaps, confirmed inversions with entry / break-even / stop, sessions and the checklist.
 * SMT reads the correlated market's candles; a bar is judged once that market's candle is in.
 *
 * Usage (main.ts): mountIfvgUltimate({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { IFVG_DEFAULTS, type IfvgModel, type IfvgParams, type IfvgResult, ifvgSession, runIfvgUltimate } from '../indicators/ifvgUltimate';
import { nyMinute } from '../indicators/barTools';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartView } from './chart';
import { alpha, chartTool, closedBars, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toolCache, type ToolGroups, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';
import { marketKey, parseMarketRef, sameMarket, smtMarket, sourceCandles } from './sourceCandles';

const ID = 'ifvg-ultimate';
export type IfvgUi = IfvgParams & { enabled: boolean; smtSrc: 'auto' | 'custom'; custom: string; shown: number; cBull: string; cBear: string } & Record<'sessions' | 'data' | 'entry' | 'be' | 'sl' | 'table' | 'aSweep' | 'aFvg' | 'aInv' | 'aBad', boolean>;
export const IFVG_UI: IfvgUi = { ...IFVG_DEFAULTS, enabled: false, smtSrc: 'auto', custom: 'binance:XAGUSDT', shown: 10, sessions: true, data: true, entry: true, be: true, sl: true, table: true, aSweep: false, aFvg: false, aInv: true, aBad: true, cBull: '#009688', cBear: '#d0475f' };
export const IFVG_GROUPS: ToolGroups<IfvgUi> = [
  ['Rules', [{ k: 'swing', label: 'Swing bars', num: [2, 20, 1] }, { k: 'sens', label: 'Displacement', options: [['Sensitive', 'Sensitive'], ['Normal', 'Normal'], ['Strict', 'Strict']] }, { k: 'window', label: 'Inversion window', options: [[6, '6 bars'], [15, '15 bars']] }, { k: 'ahead', label: 'Max bars sweep → gap', num: [2, 30, 1] }]],
  ['Stop and record', [{ k: 'buffer', label: 'Stop buffer (× ATR)', num: [0, 2, 0.05] }, { k: 'rr', label: 'Target (R)', num: [0.1, 50, 0.1] }]],
  ['SMT', [{ k: 'smt', label: 'Compare with', type: 'check' }, { k: 'smtSrc', label: '', options: [['auto', 'Auto pair'], ['custom', 'Custom']] }, { k: 'custom', label: 'Custom market', type: 'market' }]],
  ['Alerts', [{ k: 'aInv', label: 'Confirmed', type: 'check' }, { k: 'aBad', label: 'Invalidated', type: 'check' }, { k: 'aSweep', label: 'Sweeps', type: 'check' }, { k: 'aFvg', label: 'Gaps formed', type: 'check' }]],
  ['Show', [{ k: 'shown', label: 'Models drawn', num: [1, 60, 1] }, { k: 'entry', label: 'Entry', type: 'check' }, { k: 'be', label: 'Break-even', type: 'check' }, { k: 'sl', label: 'Stop', type: 'check' }, { k: 'sessions', label: 'Asia / London shade', type: 'check' }, { k: 'data', label: '08:30 data wick', type: 'check' }, { k: 'table', label: 'Checklist', type: 'check' }, { k: 'cBull', label: 'Bullish', type: 'color' }, { k: 'cBear', label: 'Bearish', type: 'color' }]],
];
export const ifvgAlertText = (t: IfvgModel, sym: string, f: (v: number) => string): string =>
  `iFVG Ultimate+ · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP ${f(t.target)} · grade ${t.grade} · break-even at ${f(t.be)}`;

export function mountIfvgUltimate(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<IfvgUi>({
    app, id: ID, name: 'iFVG Ultimate+', icon: '🪞', defaults: IFVG_UI, groups: IFVG_GROUPS, perf: true,
    tip: 'liquidity sweep → fair-value gap → inversion, graded, with stop and break-even.',
    note: 'A model = a swing is swept, a gap with displacement forms soon after, and price closes through the gap\'s far side within the window. Grade: A+ needs displacement on the confirming move, an Asia or London bar, and SMT (the paired market did not sweep its own swing). Your script draws no target: the record uses the one below, and also ends a trade when the model turns invalid. No spread or commission in it. Closed bars only; nothing is traded, not advice.',
  });
  const load = sourceCandles(app, 20_000);
  const run = toolCache<IfvgResult>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return;
    const tf = app.cfg.timeframeMs || 60_000;
    const all = app.fp!.bars;
    const pair = S.smt ? (S.smtSrc === 'custom' ? parseMarketRef(S.custom) : smtMarket(app)) : undefined;
    const other = pair && !sameMarket(app, pair) ? pair : undefined;
    const st = other && load(`${marketKey(app)}|${other.kind}:${other.symbol}`, other, tf, all[0].start, all[all.length - 2].start + tf);
    if (st && !st.to && !st.error) return drawNotice(g, tr, ID, `iFVG Ultimate+: loading ${other.symbol} for SMT…`);
    const smt = st?.to ? st : undefined;
    const p = pick<IfvgParams>(S, IFVG_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${cb.key}|${smt ? `${smt.key}|${smt.asked}|${smt.to}` : ''}`, () => {
      const b = cb.bars();
      const cut = smt ? b.filter((x) => x.t + tf <= smt.to) : b;
      return cut.length > 2 ? cut : b;
    }, (b) => {
      if (!smt) return runIfvgUltimate(b, p);
      const by = new Map(smt.bars.map((x) => [x.start, x]));
      const h: number[] = [], l: number[] = [];
      for (const x of b) {
        const o = by.get(x.t);
        h.push(o?.high ?? h[h.length - 1] ?? NaN);
        l.push(o?.low ?? l[l.length - 1] ?? NaN);
      }
      return runIfvgUltimate(b, p, { h, l });
    }, (r, b, li) => {
      const sym = app.feed?.symbol ?? '';
      const info = (text: string) => app.pushEvent({ ts: Date.now(), level: 'info', text: `iFVG Ultimate+ · ${text} · ${sym} at ${fmtP(b[li].c)}` });
      for (const t of S.aInv ? r.models.filter((q) => q.i === li).slice(-1) : []) app.pushEvent({ ts: Date.now(), level: 'signal', text: ifvgAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
      if (S.aBad && r.models.some((q) => q.bad === li)) info('a model was invalidated');
      for (const q of S.aSweep ? r.sweeps.slice(-2) : []) if (q.i === li) info(`liquidity sweep of the swing ${q.dir === 1 ? 'low' : 'high'}`);
      if (S.aFvg && r.zones[r.zones.length - 1]?.i === li) info(`${r.zones[r.zones.length - 1].gap === 1 ? 'bullish' : 'bearish'} gap after a sweep`);
    });
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const top = tr.priceTop ?? 0;
      for (let i = w.i0; i <= w.i1; i++) {
        const s = S.sessions ? ifvgSession(bars[i].t) : undefined;
        if (s) {
          g.fillStyle = s === 'Asia' ? 'rgba(33,150,243,0.07)' : 'rgba(156,39,176,0.08)';
          g.fillRect(w.X(i) - w.bw / 2, top, w.bw, tr.priceBottom - top);
        }
        if (S.data && nyMinute(bars[i].t) === 510) {
          note(g, 'DATA.H', w.X(i), tr.pToY(bars[i].h), '#ff9800', 'center');
          note(g, 'DATA.L', w.X(i), tr.pToY(bars[i].l), '#ff9800', 'center', -1);
        }
        for (const [v, col] of [[res.hi[i], 'rgba(255,82,82,0.4)'], [res.lo[i], 'rgba(76,175,80,0.4)']] as const) {
          if (!Number.isFinite(v)) continue;
          g.fillStyle = col;
          g.fillRect(w.X(i) - 1, tr.pToY(v) - 1, 2, 2);
        }
      }
      for (const q of res.pending) zone(g, tr, w.X(q.i - 2), tr.plotRight, q.top, q.bot, q.gap === 1 ? S.cBull : S.cBear, 0.1, 0.6);
      const flipped = dirFlipped(ID);
      for (const t of res.models.slice(-S.shown)) {
        const col = t.dir === 1 ? S.cBull : S.cBear;
        const edge = t.dir === 1 ? t.zone.top : t.zone.bot;
        hLine(g, tr, w.X(t.zone.i), w.X(t.i), edge, col, 2);
        if (w.inView(t.i)) tag(g, w.X(t.i), tr.pToY(edge) + t.dir * 14, `iFVG${t.dir === 1 ? '+' : '−'} ${t.grade}`, col);
        if (flipped) continue;
        const x0 = w.X(t.i), x1 = w.X(t.i + S.window);
        if (S.entry) hLine(g, tr, x0, x1, t.entry, alpha(col, 0.7), 1, [2, 3]);
        if (S.sl) hLine(g, tr, x0, x1, t.stop, 'rgba(255,82,82,0.8)', 1, [6, 4]);
        if (S.be) hLine(g, tr, x0, x1, t.be, 'rgba(255,235,59,0.8)', 1, [6, 4]);
      }
    });
    if (S.table) {
      const li = bars.length - 1;
      const s = res.sweeps[res.sweeps.length - 1], m = res.models[res.models.length - 1];
      drawTable(g, tr, ID, 'IFVG ULTIMATE+', [
        ['Last sweep', s ? `${s.dir === 1 ? 'Low' : 'High'}, ${li - s.i} bars ago` : '–'],
        ['Displacement', res.displaced ? 'OK' : 'Weak', res.displaced ? '#76ff03' : '#b8bcc8'],
        ['Session', ifvgSession(bars[li].t) ?? 'Other'],
        ['Confirmed / invalid', `${res.models.length} / ${res.models.filter((q) => q.bad !== undefined).length}`],
        ['Last grade', m?.grade ?? '–', m?.grade === 'A+' ? '#76ff03' : m?.grade === 'B' ? '#ffeb3b' : '#b8bcc8'],
        ['SMT', !S.smt ? 'off' : smt ? `vs ${other!.symbol}` : st?.error ? 'market not available' : 'no pair known', smt ? undefined : '#9e9e9e'],
      ]);
    }
    drawPerfPanel(g, tr, ID, 'IFVG ULTIMATE+', perfOf(res, () => res.models.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.models.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.target, t.exitI, t.timed)) },
      visible: () => S.enabled,
    });
  };
}
