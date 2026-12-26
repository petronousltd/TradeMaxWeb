/**
 * OTE StdDev on the chart — Indicators & Strategies → Sessions & Scalps → Opening range & session. Draws
 * src/indicators/oteStdDev.ts: the locked New York range with its middle and OTE zones, displacements, the envelope,
 * the plan lines, trades with their record and a status table.
 *
 * Usage (main.ts): mountOteStdDev({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { htfCandles } from '../indicators/barTools';
import { OTE_STD_DEFAULTS, type OteStdParams, oteStdProblem, type OteStdResult, oteStdState, type OteStdTrade, oteZone, runOteStdDev } from '../indicators/oteStdDev';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartView } from './chart';
import { alpha, arrow, chartTool, closedBars, curve, drawNotice, drawTable, hLine, HTF_OPTIONS, inPlot, note, pick, ribbon, toolCache, type ToolGroups, tradeMarks, tradeOutText, tradePanel, tradeText, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';

const ID = 'ote-stddev', NAME = 'OTE StdDev';
export type OteStdUi = OteStdParams & { enabled: boolean; days: number; htf: number } & Record<'bands' | 'zones' | 'legs' | 'plan' | 'table' | 'aIn' | 'aOut' | 'aLeg', boolean> & Record<'cBull' | 'cBear' | 'cIn' | 'cMid' | 'cOut', string>;
export const OTE_STD_UI: OteStdUi = { ...OTE_STD_DEFAULTS, enabled: false, days: 2, htf: 3_600_000, bands: true, zones: true, legs: true, plan: true, table: true, aIn: true, aOut: true, aLeg: false, cBull: '#2fbf8f', cBear: '#f0616d', cIn: '#4fae72', cMid: '#c0a640', cOut: '#b05a5a' };
export const OTE_STD_GROUPS: ToolGroups<OteStdUi> = [
  ['Session (New York time)', [{ k: 'range', label: 'Range', type: 'session' }, { k: 'end', label: 'Session end', type: 'time' }, { k: 'weekdays', label: 'Monday to Friday only', type: 'check' }]],
  ['OTE zone', [{ k: 'near', label: 'From %', num: [50, 99, 'any'] }, { k: 'far', label: 'To %', num: [51, 100, 'any'] }]],
  ['Displacement', [{ k: 'move', label: 'Move over 3 bars (× ATR)', num: [0, 20, 'any'] }, { k: 'body', label: 'Min body, share of the bar', num: [0, 1, 'any'] }, { k: 'dist', label: 'Distance from the middle, share of the range', num: [0, 3, 'any'] }]],
  ['Reaction', [{ k: 'wick', label: 'Min wick, share of the bar', num: [0, 1, 'any'] }, { k: 'react', label: 'Min body, share of the bar', num: [0, 1, 'any'] }, { k: 'need', label: 'Checks needed (of 3)', num: [1, 3, 1] }]],
  ['Plan', [{ k: 'pad', label: 'Stop beyond the range (× ATR)', num: [0, 10, 'any'] }, { k: 't1', label: 'Target 1 (R)', num: [0.1, 50, 'any'] }, { k: 't2', label: 'Target 2 (R)', num: [0.1, 50, 'any'] }, { k: 't3', label: 'Target 3 (R)', num: [0.1, 50, 'any'] }, { k: 'exit', label: 'Record closes at', options: [[1, 'Target 1'], [2, 'Target 2'], [3, 'Target 3']] }]],
  ['Envelope', [{ k: 'len', label: 'EMA length', num: [5, 500, 1] }, { k: 'width', label: 'Width', options: [['both', 'Standard deviation + ATR'], ['std', 'Standard deviation'], ['atr', 'ATR']] }, { k: 'm1', label: 'Band 1 ×', num: [0.1, 20, 'any'] }, { k: 'm2', label: 'Band 2 ×', num: [0.1, 20, 'any'] }, { k: 'm3', label: 'Band 3 ×', num: [0.1, 20, 'any'] }]],
  ['Alerts', [{ k: 'aIn', label: 'Entry', type: 'check' }, { k: 'aOut', label: 'Exit', type: 'check' }, { k: 'aLeg', label: 'Displacement', type: 'check' }]],
  ['Show', [{ k: 'bands', label: 'Envelope', type: 'check' }, { k: 'zones', label: 'Range and zones', type: 'check' }, { k: 'days', label: 'Days', num: [1, 60, 1] }, { k: 'legs', label: 'Displacements', type: 'check' }, { k: 'plan', label: 'All three targets of the newest trade', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'htf', label: 'Higher candle in the table', options: HTF_OPTIONS }, { k: 'cBull', label: 'Long', type: 'color' }, { k: 'cBear', label: 'Short', type: 'color' }, { k: 'cIn', label: 'Band 1', type: 'color' }, { k: 'cMid', label: 'Band 2', type: 'color' }, { k: 'cOut', label: 'Band 3', type: 'color' }]],
];
export const oteStdText = (t: OteStdTrade, sym: string, f: (v: number) => string): string => tradeText(NAME, t, sym, f, 'reaction in the OTE zone');
export const oteLegText = (dir: 1 | -1, sym: string, price: string): string => `${NAME} · ${dir === 1 ? 'up' : 'down'} displacement · ${sym} · close ${price}`;

export function mountOteStdDev(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<OteStdUi>({
    app, id: ID, name: NAME, icon: '🎚️', defaults: OTE_STD_UI, groups: OTE_STD_GROUPS, perf: true,
    tip: 'pullbacks into the 62–79 % zone of the first New York hour after a strong move, with a volatility envelope.',
    note: 'The range of 09:30 to 10:30 New York is locked, then a strong move away from its middle points the plan up or down. The plan waits for price to come back into the matching zone: near the low for longs, near the high for shorts. A bar there that rejects enters at its close. Stop beyond the range, targets at 1, 2 and 3 × the risk; the record closes the whole trade at target 2 or at the session end. The bands are an average with a width from standard deviation and ATR: far out means stretched, not that price must turn. The rules and numbers were chosen for this app and are not a tested edge. No spread or commission. Closed bars only; not advice.',
  });
  const run = toolCache<OteStdResult & { htf: string; htfDir: number }>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = pick<OteStdParams>(S, OTE_STD_DEFAULTS), tf = app.cfg.timeframeMs || 60_000;
    const problem = oteStdProblem(p, tf);
    if (problem) return drawNotice(g, tr, ID, `${NAME}: ${problem}`);
    const cb = closedBars(app);
    if (!cb) return;
    const { bars, res } = run(`${JSON.stringify(p)}|${S.htf}|${cb.key}`, cb.bars, (b) => {
      const h = htfCandles(b, tf, S.htf), k = h.candles[h.done[b.length - 1] - 1];
      const d = k && !k.cut ? Math.sign(k.c - k.o) : 0;
      return { ...runOteStdDev(b, p), htfDir: d, htf: !k || k.cut ? '–' : d > 0 ? 'Bullish' : d < 0 ? 'Bearish' : 'Flat' };
    }, (r, b, li) => {
      const sym = app.feed?.symbol ?? '', t = r.trades[r.trades.length - 1];
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      if (S.aOut && t?.exitI === li) say('info', tradeOutText(NAME, t, sym, fmtP(b[li].c)));
      if (S.aIn && t?.i === li) say('signal', oteStdText(t, sym, fmtP) + dirSuffix(dirOf(ID), t));
      const leg = r.days[r.days.length - 1]?.legs.slice(-1)[0];
      if (S.aLeg && leg?.i === li) say('info', oteLegText(leg.dir, sym, fmtP(b[li].c)));
    });
    const li = bars.length - 1, last = res.trades[res.trades.length - 1];
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.bands) {
        const at = (m: number) => res.mid.map((v, i) => v + res.dev[i] * m);
        const lines = [-S.m3, -S.m2, -S.m1, S.m1, S.m2, S.m3].map(at), cols = [S.cOut, S.cMid, S.cIn, S.cMid, S.cOut];
        for (let k = 0; k < 5; k++) ribbon(g, tr, w, lines[k], lines[k + 1], () => cols[k], 0.09, 0, 0, 0);
        [S.cOut, S.cMid, S.cIn, S.cIn, S.cMid, S.cOut].forEach((c, k) => curve(g, tr, w, lines[k], alpha(c, 0.6)));
        curve(g, tr, w, res.mid, '#8fb7d9', 1.5);
      }
      if (S.zones)
        for (const d of res.days.slice(-S.days)) {
          const x0 = w.X(d.from) - w.bw / 2, x1 = w.X(d.to) + w.bw / 2;
          for (const v of [d.hi, d.lo]) hLine(g, tr, x0, x1, v, '#d5dae6');
          if (d.lock === undefined) continue;
          hLine(g, tr, x0, x1, (d.hi + d.lo) / 2, '#8a8f9c', 1, [6, 4]);
          for (const dir of [1, -1] as const) {
            const z = oteZone(d, dir, p), c = dir === 1 ? S.cBull : S.cBear, z0 = w.X(d.lock) - w.bw / 2;
            zone(g, tr, z0, x1, z.hi, z.lo, c, 0.16, 0.4);
            hLine(g, tr, z0, x1, z.mid, alpha(c, 0.7), 1, [2, 3]);
          }
          if (x1 < 40 || x0 > tr.plotRight) continue;
          const x = Math.min(x1, tr.plotRight - 4);
          note(g, `range high ${fmtP(d.hi)}`, x, tr.pToY(d.hi), '#d5dae6');
          note(g, `range low ${fmtP(d.lo)}`, x, tr.pToY(d.lo), '#d5dae6', 'right', -1);
        }
      if (S.legs) for (const d of res.days) for (const q of d.legs) arrow(g, tr, w, bars, q.i, q.dir, q.dir === 1 ? S.cBull : S.cBear);
      tradeMarks(g, tr, w, ID, res.trades, bars, S.cBull, S.cBear);
      if (S.plan && last && !dirFlipped(ID)) {
        const x0 = w.X(last.i), x1 = w.X(last.exitI ?? li) + w.bw / 2;
        last.targets.forEach((v, k) => {
          if (v !== last.target) hLine(g, tr, x0, x1, v, alpha(S.cBull, 0.6), 1, [2, 3]);
          if (x1 > 0 && x0 < tr.plotRight) note(g, `T${k + 1}`, Math.min(x1 + 14, tr.plotRight - 4), tr.pToY(v) + 7, S.cBull);
        });
      }
    });
    if (S.table) {
      const s = oteStdState(bars, res), d = s.day, open = last?.exitI === undefined ? last : undefined, c = (v: number) => (v > 0 ? S.cBull : v < 0 ? S.cBear : '#ffffff');
      drawTable(g, tr, ID, 'OTE STDDEV', [
        ['Now', open ? `in a ${open.dir === 1 ? 'long' : 'short'}` : s.text, c(open?.dir ?? s.dir)],
        ['Range', d ? `${fmtP(d.lo)} – ${fmtP(d.hi)}` : '–'],
        ['Middle', d ? fmtP((d.hi + d.lo) / 2) : '–'],
        ['Price is in', s.side],
        ['Stretch from average', Number.isFinite(s.stretch) ? `${s.stretch > 0 ? '+' : ''}${s.stretch.toFixed(1)} bands` : '–'],
        [`${HTF_OPTIONS.find(([v]) => v === S.htf)?.[1]} candle`, res.htf, c(res.htfDir)],
        ...(open ? [['Stop / targets', `${fmtP(open.stop)} / ${open.targets.map(fmtP).join(' · ')}`] as const] : []),
      ]);
    }
    tradePanel(g, tr, app, ID, 'OTE STDDEV', res, bars, res.trades, () => S.enabled, [['CLOSED BY TIME', String(res.trades.filter((t) => t.timed).length)]]);
  };
}
