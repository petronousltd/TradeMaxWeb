/**
 * SMC Sniper Pro on the chart — Indicators & Strategies → FVG · OTE · zones. Draws src/indicators/smcSniper.ts (the user's Pine script "SMC Sniper Pro").
 *
 * Usage (main.ts): mountSmcSniper({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { type Bar, inHours, type Trade } from '../indicators/barTools';
import { biasPerBar, dayLevels, emaBias, lastClosed } from '../indicators/dolShared';
import { freshGap, runSmcSniper, SNIPER_DEFAULTS, type SniperParams, type SniperResult } from '../indicators/smcSniper';
import { dirSuffix } from '../notify/dirAlert';
import { dirFlipped, dirOf } from './perfPanel';
import { dayKindOf, higherCandles } from './sourceCandles';
import type { ChartView } from './chart';
import { alpha, bracket, chartTool, closedBars, curve, dotAt, drawNotice, drawTable, HTF_OPTIONS, inPlot, perList, pick, tag, toolCache, type ToolGroups, tradePanel, tradeText, viewOf } from './chartTool';

const ID = 'smc-sniper';
const H = 3_600_000;
type Show = 'asia' | 'london' | 'ny' | 'levels' | 'sweepsOn' | 'lines' | 'table' | 'aEntry' | 'aSweep';
export type SniperUi = SniperParams & Record<Show, boolean> & { enabled: boolean; gapTf: number; cBull: string; cBear: string; cFlat: string };
export const SNIPER_UI: SniperUi = { ...SNIPER_DEFAULTS, enabled: false, asia: true, london: true, ny: true, levels: true, sweepsOn: true, lines: true, table: true, aEntry: true, aSweep: false, gapTf: H, cBull: '#0ecb81', cBear: '#f6465d', cFlat: '#9598a1' };
const MODELS = { ifvg: 'Inverted gap', mss: 'Structure break + equilibrium', cisd: 'Close beyond the sweep bar' };
export const SNIPER_GROUPS: ToolGroups<SniperUi> = [
  ['Entry', [{ k: 'model', label: 'Model', options: [['ifvg', `1: ${MODELS.ifvg}`], ['mss', `2: ${MODELS.mss}`], ['cisd', `3: ${MODELS.cisd}`]] }, { k: 'fib', label: 'Equilibrium level (model 2)', num: [0.1, 0.9, 0.05] }, { k: 'swing', label: 'Swing bars', num: [2, 20, 1] }, { k: 'zones', label: 'Gaps remembered', num: [5, 30, 1] }]],
  ['Target', [{ k: 'tp', label: 'Mode', options: [['rr', 'Fixed R'], ['day', 'Previous day high / low']] }, { k: 'rr', label: 'R', num: [0.5, 50, 0.5] }]],
  ['Filters', [{ k: 'useGap', label: 'Fresh gap on', type: 'check' }, { k: 'gapTf', label: '', options: HTF_OPTIONS }, { k: 'useBias', label: '2 of 3 biases (1h, 4h, 1D)', type: 'check' }]],
  ['Alerts', [{ k: 'aEntry', label: 'Entries', type: 'check' }, { k: 'aSweep', label: 'Sweeps', type: 'check' }]],
  ['Show', [{ k: 'asia', label: 'Asia', type: 'check' }, { k: 'london', label: 'London', type: 'check' }, { k: 'ny', label: 'New York', type: 'check' }, { k: 'levels', label: 'Previous day high / low', type: 'check' }, { k: 'sweepsOn', label: 'Sweeps', type: 'check' }, { k: 'lines', label: 'Newest trade lines', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cFlat', label: 'Neutral', type: 'color' }]],
];
export const sniperAlertText = (t: Trade, sym: string, f: (v: number) => string, model: SniperParams['model']): string => tradeText('SMC Sniper Pro', t, sym, f, MODELS[model].toLowerCase());
const HOURS = [['asia', inHours('1800-0000'), 'rgba(41,98,255,0.08)'], ['london', inHours('0200-0500'), 'rgba(255,152,0,0.08)'], ['ny', inHours('0700-1000'), 'rgba(14,203,129,0.08)']] as const;

export function mountSmcSniper(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<SniperUi>({
    app, id: ID, name: 'SMC Sniper Pro', icon: '🎯', defaults: SNIPER_UI, groups: SNIPER_GROUPS, perf: true,
    tip: 'a sweep, then one of three entries, filtered by higher timeframes.',
    note: 'As in your script: a structure break also completes model 1, a set-up that is ready waits for the filters without a time limit, and the fresh-gap filter accepts a gap in either direction. That gap is only fresh for one candle of its timeframe, so signals are few. The stop is beyond the sweep plus a quarter ATR. No spread or commission in the record. Closed bars only; nothing is traded, not advice.',
  });
  const run = toolCache<SniperResult & { days: ReturnType<typeof dayLevels> }>(app);
  const higher = higherCandles(app, 3000);
  const biasOf = perList((b: Bar[]) => emaBias(b));
  const gapOf = perList(freshGap);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return;
    const end = app.fp!.bars[app.fp!.bars.length - 1].start;
    const tfs = [H, 4 * H, 24 * H, S.gapTf];
    const hs = tfs.map((tf) => higher(tf, end));
    if (hs.includes('…')) return drawNotice(g, tr, ID, 'SMC Sniper Pro: loading the higher timeframes…');
    const lists = hs.map((h) => (typeof h === 'string' ? [] : h));
    const p = pick<SniperParams>(S, SNIPER_DEFAULTS);
    const day = dayKindOf(app);
    const { bars, res } = run(`${JSON.stringify(p)}|${S.gapTf}|${day}|${cb.key}|${lists.map((h) => `${h.length}@${h[h.length - 1]?.t}`).join()}`, cb.bars, (b) => {
      const days = dayLevels(b, day);
      return { ...runSmcSniper(b, p, lists.slice(0, 3).map((h, k) => biasPerBar(b, h, tfs[k], biasOf(h))), lastClosed(b, lists[3], S.gapTf, gapOf(lists[3]), false), days), days };
    }, (r, b, li) => {
      const sym = app.feed?.symbol ?? '';
      const t = r.trades[r.trades.length - 1];
      if (S.aEntry && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: sniperAlertText(t, sym, fmtP, p.model) + dirSuffix(dirOf(ID), t) });
      const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'info', text: `SMC Sniper Pro · ${text} · ${app.feed?.symbol ?? ''} at ${fmtP(b[li].c)}` });
      for (const q of S.aSweep ? r.sweeps.slice(-2) : []) if (q.i === li) say(`swing ${q.dir === 1 ? 'low' : 'high'} swept`);
    });
    const li = bars.length - 1;
    const col = (d: number) => (d === 1 ? S.cBull : S.cBear);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const top = tr.priceTop ?? 0;
      for (let i = w.i0; i <= w.i1; i++)
        for (const [k, on, c] of HOURS)
          if (S[k] && on(bars[i].t)) {
            g.fillStyle = c;
            g.fillRect(w.X(i) - w.bw / 2, top, w.bw, tr.priceBottom - top);
          }
      if (S.levels) for (const k of ['hi', 'lo'] as const) curve(g, tr, w, res.days.map((d) => d[k]), alpha(S.cFlat, 0.8), 1, (i) => res.days[i] !== res.days[i - 1]);
      if (S.sweepsOn) for (const q of res.sweeps) dotAt(g, tr, w, bars, q.i, q.dir, col(q.dir), 6, 2);
      for (const t of res.trades) if (w.inView(t.i)) tag(g, w.X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 16, t.dir === 1 ? 'LONG' : 'SHORT', col(t.dir));
      const last = res.trades[res.trades.length - 1];
      if (last && S.lines && !dirFlipped(ID)) bracket(g, tr, w, last, li, S.cBull, S.cBear);
    });
    if (S.table)
      drawTable(g, tr, ID, 'SMC SNIPER PRO', [
        ['Model', MODELS[p.model]],
        ['Swept', res.stage ? (res.dir === 1 ? 'Low (long)' : 'High (short)') : 'No', res.stage ? col(res.dir) : S.cFlat],
        ['Second step', res.stage === 2 ? 'Done' : 'Waiting', res.stage === 2 ? S.cBull : S.cFlat],
        ['Fresh higher gap', !p.useGap ? 'off' : res.gapOk ? 'Yes' : 'No', res.gapOk ? S.cBull : S.cFlat],
        ['Biases that agree', res.dir ? `${res.agree} of 3` : '–'],
        ['Equilibrium', res.stage === 2 ? fmtP(res.eq) : '–'],
        ['Killzone', HOURS.slice(1).some(([, on]) => on(bars[li].t)) ? 'Active' : 'Off'],
      ]);
    tradePanel(g, tr, app, ID, 'SMC SNIPER PRO', res, bars, res.trades, () => S.enabled);
  };
}
