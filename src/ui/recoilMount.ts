/**
 * RECOIL on the chart — Indicators & Strategies → Opening range & session. Draws src/indicators/recoil.ts (the user's Pine script "RECOIL AMZN").
 *
 * Usage (main.ts): mountRecoil({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { atr } from '../indicators/library';
import { lastClosed } from '../indicators/dolShared';
import type { Bar } from '../indicators/barTools';
import { RECOIL_DEFAULTS, type RecoilLevel, type RecoilParams, type RecoilResult, type RecoilTrade, runRecoil } from '../indicators/recoil';
import { dirSuffix } from '../notify/dirAlert';
import { dirFlipped, dirOf } from './perfPanel';
import { higherCandles } from './sourceCandles';
import type { ChartView } from './chart';
import { alpha, arrow, chartTool, closedBars, curve, dotAt, drawNotice, drawTable, hLine, inPlot, note, perList, pick, toolCache, type ToolGroups, tradePanel, tradeText, viewOf } from './chartTool';

const ID = 'recoil';
const DAY = 86_400_000;
type Show = 'ranges' | 'armedOn' | 'lines' | 'table' | 'aArmed' | 'aEntry' | 'aLevels';
export type RecoilUi = RecoilParams & Record<Show, boolean> & { enabled: boolean; cBull: string; cBear: string; cFlat: string };
export const RECOIL_UI: RecoilUi = { ...RECOIL_DEFAULTS, enabled: false, ranges: true, armedOn: true, lines: true, table: true, aArmed: false, aEntry: true, aLevels: true, cBull: '#009688', cBear: '#ff9800', cFlat: '#9e9e9e' };
export const RECOIL_GROUPS: ToolGroups<RecoilUi> = [
  ['Set-up', [{ k: 'pivot', label: 'Pivot bars', num: [2, 20, 1] }, { k: 'atr', label: 'ATR length', num: [5, 50, 1] }, { k: 'disp', label: 'Min body (× ATR)', num: [0.1, 2, 0.1] }, { k: 'ttl', label: 'Sweep to entry (bars)', num: [1, 50, 1] }, { k: 'buffer', label: 'Stop buffer (× ATR)', num: [0, 1, 0.05] }]],
  ['Session and levels', [{ k: 'hours', label: 'Hours (New York)', type: 'session' }, { k: 'scale', label: 'First scale (price points)', num: [0.00001, 1e6, 'any'] }, { k: 'exit', label: 'Record closes at', options: [['target', 'Target'], ['runner', 'Runner']] }]],
  ['Alerts', [{ k: 'aEntry', label: 'Entries', type: 'check' }, { k: 'aLevels', label: 'Levels and stop', type: 'check' }, { k: 'aArmed', label: 'Sweeps', type: 'check' }]],
  ['Show', [{ k: 'ranges', label: 'Session ranges', type: 'check' }, { k: 'armedOn', label: 'Sweep dots', type: 'check' }, { k: 'lines', label: 'Newest trade lines', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cFlat', label: 'Neutral', type: 'color' }]],
];
export const recoilAlertText = (t: RecoilTrade, sym: string, f: (v: number) => string): string => tradeText('RECOIL', t, sym, f, `grade ${t.grade} · scale ${f(t.scale)} · runner ${f(t.runner)}`);
const LEVELS: ReadonlyArray<readonly [RecoilLevel | 'stop', string]> = [['scale', 'first scale'], ['goal', 'target'], ['runner', 'runner'], ['stop', 'stop']];

export function mountRecoil(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<RecoilUi>({
    app, id: ID, name: 'RECOIL', icon: '🪃', defaults: RECOIL_UI, groups: RECOIL_GROUPS, perf: true,
    tip: 'session sweep and strong close back, with scale, target and runner levels.',
    note: 'Your script is made for AMZN on 1 minute. It works on other charts here, but set the first scale to a fitting distance: 1 point is little on NQ and huge on EURUSD. Target and runner are a quarter and half of the daily ATR from the session open, or 2R and 3R when price is already past them. The record closes the whole trade at one level; a new entry replaces the running trade. No spread or commission in it. Closed bars only; nothing is traded, not advice.',
  });
  const run = toolCache<RecoilResult & { daily: number[] }>(app);
  const higher = higherCandles(app, 400);
  const atrOf = perList((b: Bar[]) => atr({ open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: [], delta: [], time: [] }, 14));
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    if ((app.cfg.timeframeMs || 60_000) > 3_600_000) return drawNotice(g, tr, ID, 'RECOIL: use a chart of 1h or lower');
    const cb = closedBars(app);
    if (!cb) return;
    const end = app.fp!.bars[app.fp!.bars.length - 1].start;
    const h = higher(DAY, end);
    if (h === '…') return drawNotice(g, tr, ID, 'RECOIL: loading daily candles…');
    const days = typeof h === 'string' ? [] : h;
    const p = pick<RecoilParams>(S, RECOIL_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${cb.key}|${days.length}@${days[days.length - 1]?.t}`, cb.bars, (b) => {
      const daily = lastClosed(b, days, DAY, atrOf(days), NaN);
      return { ...runRecoil(b, p, daily), daily };
    }, (r, b, li) => {
      const sym = app.feed?.symbol ?? '';
      const t = r.trades[r.trades.length - 1];
      if (S.aEntry && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: recoilAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), t) });
      const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'info', text: `RECOIL · ${text} · ${app.feed?.symbol ?? ''} at ${fmtP(b[li].c)}` });
      for (const q of S.aArmed ? r.armed.slice(-2) : []) if (q.i === li) say(`${q.dir === 1 ? 'low' : 'high'} swept, waiting for a strong close back`);
      if (S.aLevels && t) for (const [k, name] of LEVELS) if (t.hits[k] === li) say(`${name} reached`);
    });
    const t = res.trades[res.trades.length - 1];
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.ranges) for (const [f, col, a] of [[0.25, S.cBull, 0.4], [0.5, S.cBull, 0.7], [-0.25, S.cBear, 0.4], [-0.5, S.cBear, 0.7]] as const) curve(g, tr, w, res.open.map((o, i) => (i >= w.i0 && i <= w.i1 ? o + res.daily[i] * f : NaN)), alpha(col, a), 1, (i) => res.open[i] !== res.open[i - 1]);
      if (S.armedOn) for (const q of res.armed) dotAt(g, tr, w, bars, q.i, q.dir, S.cFlat);
      for (const q of res.trades) arrow(g, tr, w, bars, q.i, q.dir, q.dir === 1 ? S.cBull : S.cBear, 12);
      if (!t || !S.lines || dirFlipped(ID)) return;
      const col = t.dir === 1 ? S.cBull : S.cBear;
      const x0 = w.X(t.i), x1 = tr.plotRight;
      for (const [v, name, c, dash] of [[t.entry, `Entry (${t.grade})`, col, []], [t.stop, 'Stop', '#ff5252', [6, 4]], [t.scale, 'Scale', S.cFlat, [2, 3]], [t.goal, 'Target', col, [2, 3]], [t.runner, 'Runner', col, [6, 4]]] as Array<[number, string, string, number[]]>) {
        if (!Number.isFinite(v)) continue;
        hLine(g, tr, x0, x1, v, c, 1, dash);
        note(g, name, x1 - 6, tr.pToY(v), c);
      }
    });
    if (S.table) {
      const live = t && t.hits.stop === undefined && t.hits.runner === undefined;
      const val = (k: RecoilLevel) => (t && Number.isFinite(t[k]) ? `${fmtP(t[k])}${t.hits[k] !== undefined ? ' ✓' : ''}` : '–');
      drawTable(g, tr, ID, 'RECOIL', [
        ['Open trade', live ? (t.dir === 1 ? 'Long' : 'Short') : 'None', live ? (t.dir === 1 ? S.cBull : S.cBear) : undefined],
        ['Last grade', t?.grade ?? '–'],
        ['Entry', t ? fmtP(t.entry) : '–'],
        ['Stop', t ? `${fmtP(t.stop)}${t.hits.stop !== undefined ? ' ✗' : ''}` : '–', '#ff5252'],
        ['Scale', val('scale')],
        ['Target', val('goal')],
        ['Runner', val('runner')],
        ['Warning', t?.wide ? 'Wide stop for this volatility' : !days.length ? 'No daily candles: 2R / 3R' : 'None', t?.wide || !days.length ? '#ffb74d' : undefined],
      ]);
    }
    tradePanel(g, tr, app, ID, 'RECOIL', res, bars, res.trades, () => S.enabled);
  };
}
