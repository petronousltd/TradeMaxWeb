/**
 * SMC Suite on the chart — Indicators & Strategies → Market structure. Draws src/indicators/smcSuite.ts (the user's Pine script "Smart Money Concepts Suite").
 *
 * Usage (main.ts): mountSmcSuite({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { TF_WEEK } from '../core/timeframes';
import type { Bar } from '../indicators/barTools';
import { emaBias } from '../indicators/dolShared';
import { lastMonths, runSmcSuite, SMC_DEFAULTS, type SmcParams, type SmcResult } from '../indicators/smcSuite';
import { chartVolume, higherCandles, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';
import type { ChartView } from './chart';
import { alpha, chartTool, drawNotice, drawTable, hLine, inPlot, note, paintBar, perList, pick, tag, toBar, toolCache, type ToolGroups, trendRow, viewOf, zone } from './chartTool';

const ID = 'smc-suite';
const DAY = 86_400_000;
type Show = 'swingOn' | 'innerOn' | 'blocksOn' | 'weigh' | 'gapsOn' | 'used' | 'bprOn' | 'equalOn' | 'sweepsOn' | 'pdOn' | 'day' | 'week' | 'month' | 'quarter' | 'candles' | 'table' | 'aSwing' | 'aInner' | 'aGap' | 'aEqual' | 'aSweep';
export type SmcUi = SmcParams & Record<Show, boolean> & { enabled: boolean; src: VolumeSource; custom: string; gapMax: number; cBull: string; cBear: string; cGapUp: string; cGapDown: string };
export const SMC_UI: SmcUi = { ...SMC_DEFAULTS, enabled: false, swingOn: true, innerOn: true, blocksOn: true, weigh: true, gapsOn: true, used: false, bprOn: true, equalOn: true, sweepsOn: true, pdOn: true, day: true, week: true, month: false, quarter: false, candles: true, table: true, aSwing: true, aInner: false, aGap: false, aEqual: false, aSweep: true, src: 'auto', custom: 'binance:XAUUSDT', gapMax: 8, cBull: '#2962ff', cBear: '#ff5252', cGapUp: '#00bcd4', cGapDown: '#ff7043' };
const BY = [['Wick', 'Wick'], ['Close', 'Close']] as const;
export const SMC_GROUPS: ToolGroups<SmcUi> = [
  ['Structure', [{ k: 'swing', label: 'Swing length', num: [5, 300, 1] }, { k: 'inner', label: 'Internal length', num: [2, 100, 1] }, { k: 'swingOn', label: 'Swing', type: 'check' }, { k: 'innerOn', label: 'Internal', type: 'check' }, { k: 'candles', label: 'Colour candles', type: 'check' }]],
  ['Order blocks', [{ k: 'blocksOn', label: 'Show', type: 'check' }, { k: 'look', label: 'Search bars', num: [3, 50, 1] }, { k: 'blocks', label: 'Open blocks a side', num: [1, 20, 1] }, { k: 'obBy', label: 'Used up by', options: BY }, { k: 'weigh', label: 'Shade by volume', type: 'check' }, { k: 'src', label: 'Volume source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Fair-value gaps', [{ k: 'gapsOn', label: 'Show', type: 'check' }, { k: 'gapMax', label: 'Newest', num: [1, 100, 1] }, { k: 'minGap', label: 'Min size (× ATR)', num: [0, 20, 0.05] }, { k: 'gapBy', label: 'Used up by', options: BY }, { k: 'bprOn', label: 'Balanced ranges', type: 'check' }, { k: 'used', label: 'Used zones too', type: 'check' }]],
  ['Liquidity', [{ k: 'equalOn', label: 'Equal highs / lows', type: 'check' }, { k: 'equal', label: 'Tolerance (× ATR)', num: [0.01, 5, 0.01] }, { k: 'sweepsOn', label: 'Sweeps', type: 'check' }, { k: 'pdOn', label: 'Premium / discount', type: 'check' }]],
  ['Previous high / low', [{ k: 'day', label: 'Day', type: 'check' }, { k: 'week', label: 'Week', type: 'check' }, { k: 'month', label: 'Month', type: 'check' }, { k: 'quarter', label: 'Quarter', type: 'check' }]],
  ['Alerts', [{ k: 'aSwing', label: 'Swing breaks', type: 'check' }, { k: 'aInner', label: 'Internal breaks', type: 'check' }, { k: 'aSweep', label: 'Sweeps', type: 'check' }, { k: 'aGap', label: 'Gaps', type: 'check' }, { k: 'aEqual', label: 'Equal levels', type: 'check' }]],
  ['Table and colours', [{ k: 'table', label: 'Bias table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }, { k: 'cGapUp', label: 'Bullish gap', type: 'color' }, { k: 'cGapDown', label: 'Bearish gap', type: 'color' }]],
];
const TFS: ReadonlyArray<readonly [string, number]> = [['15m', 900_000], ['1h', 3_600_000], ['4h', 14_400_000], ['1D', DAY]];

export function mountSmcSuite(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<SmcUi>({
    app, id: ID, name: 'SMC Suite', icon: '🏛️', defaults: SMC_UI, groups: SMC_GROUPS,
    tip: 'structure breaks, order blocks, fair-value gaps, equal levels, sweeps and premium / discount.',
    note: 'Break labels: BOS = with the trend, CHoCH = against it, i = internal. A swing needs as many bars after it as its length, so it is known that much later. Only the newest open zones are drawn to keep the chart readable. Marks only, no entries. Closed bars only.',
  });
  const volume = chartVolume(app);
  const higher = higherCandles(app, 1000);
  const run = toolCache<SmcResult>(app);
  const biasOf = perList((b: Bar[]) => (b.length < 50 ? 'n/a' : emaBias(b)[b.length - 1]));
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const vol = S.blocksOn && S.weigh;
    const vb = volume(vol ? S.src : 'chart', S.custom);
    if (vol && vb?.note) drawNotice(g, tr, ID, `SMC Suite: ${vb.note}`);
    if (!vb?.bars.length) return;
    const p = pick<SmcParams>(S, SMC_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.map(toBar), (b) => runSmcSuite(b, p), (r, b, li) => {
      const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'info', text: `SMC Suite · ${text} · ${app.feed?.symbol ?? ''} at ${fmtP(b[li].c)}` });
      const at = <T extends { i: number }>(list: T[]) => (list[list.length - 1]?.i === li ? list[list.length - 1] : undefined);
      const [s, n, q, z, e] = [at(r.swing), at(r.inner), at(r.sweeps), at(r.gaps), at(r.equal)];
      const way = (d: number) => (d === 1 ? 'bullish' : 'bearish');
      if (S.aSwing && s) say(`${way(s.dir)} ${s.choch ? 'CHoCH' : 'BOS'}`);
      if (S.aInner && n) say(`${way(n.dir)} internal ${n.choch ? 'CHoCH' : 'BOS'}`);
      if (S.aSweep && q) say(`swing ${q.dir === 1 ? 'low' : 'high'} swept and reclaimed`);
      if (S.aGap && z) say(`${way(z.dir)} fair-value gap`);
      if (S.aEqual && e) say(`equal ${e.side === 1 ? 'highs' : 'lows'}`);
    });
    const li = bars.length - 1;
    const end = bars[li].t + (app.cfg.timeframeMs || 60_000);
    const col = (d: number) => (d === 1 ? S.cBull : S.cBear);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const right = tr.plotRight;
      if (S.pdOn && res.pd) {
        const { from, hi, lo } = res.pd;
        const at = (f: number) => lo + (hi - lo) * f;
        for (const [a, z, c, name] of [[1, 0.79, S.cBear, 'Premium'], [0.55, 0.45, '#9e9e9e', 'Equilibrium'], [0.21, 0, S.cBull, 'Discount']] as const) {
          zone(g, tr, w.X(from), right, at(a), at(z), c, 0.1);
          note(g, name, right - 6, tr.pToY(at(z)), alpha(c, 0.8));
        }
      }
      if (S.gapsOn) for (const z of res.gaps.filter((q) => S.used || q.end === undefined).slice(-S.gapMax)) zone(g, tr, w.X(z.from), z.end === undefined ? right : w.X(z.end), z.top, z.bot, z.dir === 1 ? S.cGapUp : S.cGapDown, z.end === undefined ? 0.2 : 0.08, 0.5);
      if (S.blocksOn)
        for (const z of S.used ? res.blocks.slice(-4 * p.blocks) : res.blocks.filter((q) => q.end === undefined)) zone(g, tr, w.X(z.from), z.end === undefined ? right : w.X(z.end), z.top, z.bot, z.end === undefined ? col(z.dir) : '#9e9e9e', z.end !== undefined ? 0.1 : S.weigh ? Math.min(0.6, 0.15 + z.rel * 0.15) : 0.3, 0.7);
      if (S.candles) for (let i = w.i0; i <= w.i1; i++) if (res.trend[i]) paintBar(g, tr, bars[i], col(res.trend[i]));
      if (S.bprOn) for (const q of res.bpr) if (w.inView(q.i)) tag(g, w.X(q.i - 1), tr.pToY((q.top + q.bot) / 2), 'BPR', '#9c27b0');
      if (S.equalOn)
        for (const q of res.equal) {
          if (q.b < w.i0 || q.a > w.i1) continue;
          const c = q.side === 1 ? S.cBear : S.cBull;
          g.strokeStyle = c;
          g.lineWidth = 1;
          g.setLineDash([6, 4]);
          g.beginPath();
          g.moveTo(w.X(q.a), tr.pToY(q.pa));
          g.lineTo(w.X(q.b), tr.pToY(q.pb));
          g.stroke();
          g.setLineDash([]);
          note(g, q.side === 1 ? 'EQH' : 'EQL', w.X(q.b), tr.pToY(q.pb), c, 'center', q.side);
        }
      for (const [on, list, pre, a] of [[S.innerOn, res.inner, 'i', 0.55], [S.swingOn, res.swing, '', 1]] as const)
        for (const q of on ? list : []) if (w.inView(q.i)) note(g, `${pre}${q.choch ? 'CHoCH' : 'BOS'}`, w.X(q.i), tr.pToY(q.dir === 1 ? bars[q.i].l : bars[q.i].h), alpha(col(q.dir), a), 'center', -q.dir);
      if (S.sweepsOn) for (const q of res.sweeps) if (w.inView(q.i)) note(g, 'SWEEP', w.X(q.i), tr.pToY(q.dir === 1 ? bars[q.i].l : bars[q.i].h) + q.dir * 11, col(q.dir), 'center', -q.dir);
      const level = (name: string, c: string, v: { from: number; hi: number; lo: number } | undefined) => {
        if (!v) return;
        const x0 = tr.tsToX(Math.max(v.from, bars[0].t));
        for (const [q, s] of [[v.hi, 'H'], [v.lo, 'L']] as const) {
          hLine(g, tr, x0, right, q, c);
          note(g, `P${name}${s}`, right - 6, tr.pToY(q), c);
        }
      };
      const newest = (tf: number) => {
        const h = higher(tf, end);
        const x = typeof h === 'string' ? undefined : h[h.length - 1];
        return x && { from: x.t + tf, hi: x.h, lo: x.l };
      };
      if (S.day) level('D', '#ff9800', newest(DAY));
      if (S.week) level('W', '#e040fb', newest(TF_WEEK));
      const days = S.month || S.quarter ? higher(DAY, end) : '…';
      if (typeof days !== 'string') {
        if (S.month) level('M', '#c6ff00', lastMonths(days, 1, end));
        if (S.quarter) level('Q', '#26a69a', lastMonths(days, 3, end));
      }
    });
    if (S.table)
      drawTable(g, tr, ID, 'SMC SUITE', TFS.map(([name, tf]) => {
        const h = higher(tf, end);
        return trendRow(`${name} bias`, typeof h === 'string' ? h : biasOf(h), S.cBull, S.cBear);
      }));
  };
}
