/**
 * Inflection Ladder on the chart — Indicators & Strategies → Sessions & Scalps → Opening range & session. Draws
 * src/indicators/inflectionLadder.ts (the user's Pine script): the day's levels above the last close, first touches,
 * reversals at them, and INF marks on rejected new highs and lows.
 *
 * Usage (main.ts): mountInflectionLadder({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { type LadderColour, LADDER_DEFAULTS, LADDER_OLDER_TF, ladderName, type LadderParams, type LadderResult, type LadderReversal, ladderTag, runInflectionLadder } from '../indicators/inflectionLadder';
import type { ChartView } from './chart';
import { chartTool, closedBars, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toolCache, type ToolGroups, viewOf } from './chartTool';
import { dayKindFor, higherCandles } from './sourceCandles';

const ID = 'inflection-ladder', NAME = 'Inflection Ladder';
export type LadderUi = LadderParams & Record<'dots' | 'prices' | 'table' | 'aRev' | 'aInfl', boolean> & { enabled: boolean; history: number } & Record<'cGreen' | 'cRed' | 'cWhite' | 'cYellow' | 'cUp' | 'cDown', string>;
export const LADDER_UI: LadderUi = {
  ...LADDER_DEFAULTS, enabled: false, history: 3, dots: true, prices: true, table: true, aRev: true, aInfl: false,
  cGreen: '#00e676', cRed: '#ff5252', cWhite: '#ffffff', cYellow: '#ffeb3b', cUp: '#00bcd4', cDown: '#ff9800',
};
export const LADDER_GROUPS: ToolGroups<LadderUi> = [
  ['Levels', [{ k: 'anchor', label: 'Green line price (0 = last close of the day before)', num: [0, 1e9, 'any'] }, { k: 'red', label: 'Red +%', num: [-50, 50, 'any'] }, { k: 'white', label: 'White +%', num: [-50, 50, 'any'] }, { k: 'yellow', label: 'Yellow +%', num: [-50, 50, 'any'] }, { k: 'mirror', label: 'Mirror below the green line', type: 'check' }]],
  ['Reversals', [{ k: 'first', label: 'First touch of each line only', type: 'check' }, { k: 'reject', label: 'Close back from the line by (points)', num: [0, 1e6, 'any'] }]],
  ['Inflection marks', [{ k: 'infl', label: 'Show', type: 'check' }, { k: 'lookback', label: 'New high / low of the last (bars)', num: [2, 1000, 1] }, { k: 'wick', label: 'Min wick (part of the bar)', num: [0, 1, 'any'] }, { k: 'body', label: 'Max body in ATR (0 = off)', num: [0, 50, 'any'] }]],
  ['Alerts', [{ k: 'aRev', label: 'Reversal at a line', type: 'check' }, { k: 'aInfl', label: 'Inflection (frequent)', type: 'check' }]],
  ['Show', [{ k: 'history', label: 'Days with lines', num: [1, 60, 1] }, { k: 'dots', label: 'Dot on first touch', type: 'check' }, { k: 'prices', label: 'Prices', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cGreen', label: 'Green', type: 'color' }, { k: 'cRed', label: 'Red', type: 'color' }, { k: 'cWhite', label: 'White', type: 'color' }, { k: 'cYellow', label: 'Yellow', type: 'color' }, { k: 'cUp', label: 'Inflection up', type: 'color' }, { k: 'cDown', label: 'Inflection down', type: 'color' }]],
];
export const ladderAlertText = (r: LadderReversal, sym: string, f: (v: number) => string): string => `${NAME} · ${r.dir === 1 ? 'bullish' : 'bearish'} reversal at the ${ladderName(r.level)} ${f(r.level.p)} · ${sym}`;
export const inflectionAlertText = (dir: 1 | -1, sym: string, price: string): string => `${NAME} · ${dir === 1 ? 'bullish' : 'bearish'} inflection · ${sym} · close ${price}`;

export function mountInflectionLadder(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<LadderUi>({
    app, id: ID, name: NAME, icon: '🪜', defaults: LADDER_UI, groups: LADDER_GROUPS,
    tip: 'daily levels above the last close with reversals at them, and marks on rejected new highs and lows.',
    note: 'The green line is the last close of the day before (18:00 New York; 00:00 UTC for coins). Red, white and yellow lie 0.30, 0.60 and 0.75 % above it: these numbers come from one NQ day only, so treat them as a guess and adjust them. ▲ / ▼ = a bar touched a line and closed back on the side it came from. The 2-point default suits NQ: on currencies and cheap coins use a much smaller number, or 0. INF = a new high or low rejected with a wick; it is an approximation made for the 1-minute chart and fires often. Marks only, no entries or stops. Closed bars only; not advice.',
  });
  const colour: Record<LadderColour, () => string> = { green: () => S.cGreen, red: () => S.cRed, white: () => S.cWhite, yellow: () => S.cYellow };
  const run = toolCache<LadderResult>(app), higher = higherCandles(app, 3000);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    if ((app.cfg.timeframeMs || 60_000) > 3_600_000) return drawNotice(g, tr, ID, `${NAME}: use a chart of 1h or lower`);
    const cb = closedBars(app);
    if (!cb) return;
    const p = pick<LadderParams>(S, LADDER_DEFAULTS), sym = app.feed?.symbol ?? '', kind = dayKindFor(app.feed?.feedKind ?? '', sym);
    // On a feed with a short 1-minute history the day began before the first candle.
    const first = app.fp?.bars[0]?.start, got = first !== undefined && (app.cfg.timeframeMs || 60_000) < LADDER_OLDER_TF ? higher(LADDER_OLDER_TF, first) : [];
    const older = typeof got === 'string' ? [] : got;
    const { bars, res } = run(`${JSON.stringify(p)}|${kind}|${older.length}@${older[older.length - 1]?.t}|${cb.key}`, cb.bars, (b) => runInflectionLadder(b, p, kind, older), (r, b, li) => {
      const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'signal', text });
      if (S.aRev) for (const q of r.reversals.slice(-7)) if (q.i === li) say(ladderAlertText(q, sym, fmtP));
      const last = r.inflections[r.inflections.length - 1];
      if (S.aInfl && last?.i === li) say(inflectionAlertText(last.dir, sym, fmtP(b[li].c)));
    });
    const li = bars.length - 1, today = res.days[res.days.length - 1];
    const w = viewOf(app, tr, bars);
    inPlot(g, tr, () => {
      for (const d of res.days.slice(-S.history)) {
        const x0 = w.X(d.from) - w.bw / 2, x1 = w.X(d.to === li ? li + 1 : d.to) + w.bw / 2;
        if (x1 < 0 || x0 > tr.plotRight) continue;
        for (const l of d.levels) {
          const c = colour[l.colour]();
          hLine(g, tr, x0, x1, l.p, c, 1, l.mirror ? [2, 3] : []);
          if (S.prices) note(g, `${ladderTag(l)} ${fmtP(l.p)}`, Math.max(4, x0 + 2), tr.pToY(l.p), c, 'left');
          if (S.dots && l.hit !== undefined && l.hit >= 0 && w.inView(l.hit)) {
            g.fillStyle = c;
            g.beginPath();
            g.arc(w.X(l.hit), tr.pToY(l.p), 4, 0, Math.PI * 2);
            g.fill();
          }
        }
      }
      // Marks on one side of a bar stack.
      const used = new Map<string, number>();
      const mark = (i: number, dir: 1 | -1, text: string, c: string) => {
        if (!w.inView(i)) return;
        const k = `${i}|${dir}`, n = used.get(k) ?? 0;
        used.set(k, n + 1);
        tag(g, w.X(i), tr.pToY(dir === 1 ? bars[i].l : bars[i].h) + dir * (14 + n * 16), text, c);
      };
      for (const r of res.reversals) mark(r.i, r.dir, `${r.dir === 1 ? '▲' : '▼'} ${ladderTag(r.level)}`, r.dir === 1 ? '#26a69a' : '#ef5350');
      for (const q of res.inflections) mark(q.i, q.dir, 'INF', q.dir === 1 ? S.cUp : S.cDown);
    });
    if (S.table)
      drawTable(g, tr, ID, 'INFLECTION LADDER', today
        ? [...today.levels].sort((a, z) => z.p - a.p).map((l): [string, string, string] => [ladderName(l)[0].toUpperCase() + ladderName(l).slice(1), `${fmtP(l.p)}${l.hit === undefined ? '' : ' · touched'}`, colour[l.colour]()])
        : [['Levels', 'need the day before']]);
  };
}
