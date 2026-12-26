/**
 * Overnight Long, Night Long and Weak Close Bounce (src/indicators/overnightLong.ts, nightLong.ts, weakClose.ts) on the
 * chart: three long-only strategies without a stop, ported from the user's Python scripts. A line from each buy to its sale with the
 * result in %, a status table and a performance panel in % (no R, and no Direction button: there is no stop to turn).
 *
 * Usage (main.ts): mountPctTrades({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { NIGHT_LONG_DEFAULTS, nightLongProblem, type NightLongParams, runNightLong } from '../indicators/nightLong';
import { overnightTfOk, runOvernightLong } from '../indicators/overnightLong';
import { pctStats, type PctTrade, signedPct } from '../indicators/pctTrades';
import { closePlace, runWeakClose, WEAK_CLOSE_DEFAULTS, type WeakCloseParams } from '../indicators/weakClose';
import type { ChartView } from './chart';
import { arrow, chartTool, closedBars, drawNotice, drawTable, inPlot, note, pick, toolCache, type ToolField, type ToolGroups, viewOf } from './chartTool';
import { drawPerfPanel, perfOf } from './perfPanel';

export interface OvnUi {
  enabled: boolean;
  table: boolean;
  aIn: boolean;
  aOut: boolean;
  cBull: string;
  cBear: string;
}
export type NightLongUi = NightLongParams & OvnUi;
export type WeakCloseUi = WeakCloseParams & OvnUi;
export const OVN_UI: OvnUi = { enabled: false, table: true, aIn: true, aOut: true, cBull: '#26a69a', cBear: '#ef5350' };
export const NIGHT_LONG_UI: NightLongUi = { ...NIGHT_LONG_DEFAULTS, ...OVN_UI };
export const WEAK_CLOSE_UI: WeakCloseUi = { ...WEAK_CLOSE_DEFAULTS, ...OVN_UI };
const LOOK: ToolField<OvnUi>[] = [{ k: 'aIn', label: 'Alert on the buy', type: 'check' }, { k: 'aOut', label: 'on the sale', type: 'check' }, { k: 'table', label: 'Status table', type: 'check' }, { k: 'cBull', label: 'Gain', type: 'color' }, { k: 'cBear', label: 'Loss', type: 'color' }];
export const OVN_GROUPS: ToolGroups<OvnUi> = [['Alerts and view', LOOK]];
export const NIGHT_LONG_GROUPS: ToolGroups<NightLongUi> = [
  ['Times (New York)', [{ k: 'from', label: 'Buys on the first candle from', type: 'time' }, { k: 'minutes', label: 'Within minutes', num: [1, 720, 1] }, { k: 'flat', label: 'Sells at', type: 'time' }]],
  ['Alerts and view', LOOK],
];
export const WEAK_CLOSE_GROUPS: ToolGroups<WeakCloseUi> = [
  ['Buy', [{ k: 'limit', label: 'Close in the lowest % of the candle', num: [0, 100, 'any'] }, { k: 'skip', label: 'No buys on', options: [[5, 'Friday'], [-1, 'No day off'], [1, 'Monday'], [2, 'Tuesday'], [3, 'Wednesday'], [4, 'Thursday'], [6, 'Saturday'], [0, 'Sunday']] }, { k: 'perDay', label: 'Buys a day (0 = no limit)', num: [0, 100, 1] }]],
  ['Sell on a close above the entry, or', [{ k: 'timed', label: 'at a closing time', type: 'check' }, { k: 'flat', label: 'New York time', type: 'time' }]],
  ['Alerts and view', LOOK],
];

/** How each tool words its sale; also used by the scanner. */
export const OVN_SELLS = "sold on the next session's first bar";
const ny = (t: string): string => `${t.slice(0, 2)}:${t.slice(2)} New York`;
export const nightSells = (p: Pick<NightLongParams, 'flat'>): string => `sold at ${ny(p.flat)}`;
export const nightWaits = (p: Pick<NightLongParams, 'from'>): string => `buys the first candle from ${ny(p.from)}`;
export const weakCloseSells = (p: Pick<WeakCloseParams, 'timed' | 'flat'>): string => `sold on a close above the entry${p.timed ? ` or at ${ny(p.flat)}` : ''}`;
export const pctInText = (name: string, t: PctTrade, sym: string, f: (v: number) => string, sells: string): string => `${name} · LONG ${sym} @ ${f(t.entry)} · no stop · ${sells}`;
export const pctOutText = (name: string, t: PctTrade, sym: string, f: (v: number) => string): string => `${name} · long closed (${t.why}) · ${sym} ${signedPct(t.pct!)} · price ${f(t.exit!)}`;

interface Def<S extends OvnUi> {
  id: string;
  name: string;
  icon: string;
  tip: string;
  note: string;
  ui: S;
  groups: ToolGroups<S>;
  /** Why this timeframe cannot be used; '' when it can. */
  problem: (tf: number, S: Readonly<S>) => string;
  /** The settings that change the result. */
  key: (S: Readonly<S>) => string;
  run: (b: Bar[], S: Readonly<S>, tf: number) => PctTrade[];
  sells: (S: Readonly<S>) => string;
  /** The table's last row while there is no position. */
  waits: (last: Bar, S: Readonly<S>) => [string, string];
}

const ALWAYS = 'There is no stop: a bad trade counts in full, so results are in %, not in R. No spread, commission or financing in the record. Closed bars only; nothing is traded, not advice.';
export function mountPctTrades(ctx: { app: OrderflowApp; chart: ChartView }): void {
  mount<OvnUi>(ctx, {
    id: 'overnight-long', name: 'Overnight Long', icon: '🌙', ui: OVN_UI, groups: OVN_GROUPS,
    tip: 'buys the last bar of the New York session and sells on the first bar of the next one.',
    note: `Buys the close of the bar that ends at 16:00 New York and sells at the close of the next session's first bar, Monday to Friday; Friday's trade is held over the weekend. Days with an early close are skipped. ${ALWAYS}`,
    problem: (tf) => (overnightTfOk(tf) ? '' : 'use a chart of 30m or lower that fits the New York session'),
    key: () => '',
    run: (b, _S, tf) => runOvernightLong(b, tf),
    sells: () => OVN_SELLS,
    waits: () => ['Next', 'buys on the 16:00 New York close'],
  });
  mount<NightLongUi>(ctx, {
    id: 'night-long', name: 'Night Long', icon: '🌃', ui: NIGHT_LONG_UI, groups: NIGHT_LONG_GROUPS,
    tip: 'buys the start of the futures day at 18:00 New York and sells at 09:30.',
    note: `Buys the close of the first candle that starts between 18:00 and 18:15 New York and sells at 09:30, once a night. It needs a market that trades in the evening: futures, forex or crypto, not stocks. ${ALWAYS}`,
    problem: (tf, S) => nightLongProblem(S, tf),
    key: (S) => JSON.stringify(pick<NightLongParams>(S, NIGHT_LONG_DEFAULTS)),
    run: (b, S, tf) => runNightLong(b, pick<NightLongParams>(S, NIGHT_LONG_DEFAULTS), tf),
    sells: nightSells,
    waits: (_x, S) => ['Next', nightWaits(S)],
  });
  mount<WeakCloseUi>(ctx, {
    id: 'weak-close', name: 'Weak Close Bounce', icon: '🪃', ui: WEAK_CLOSE_UI, groups: WEAK_CLOSE_GROUPS,
    tip: 'buys a candle that closes near its low and sells on the first close above the entry, or at the closing time.',
    note: `Buys when the close is in the lowest 20 % of the candle, but not on Fridays. A weak candle right after another one is no new signal. On a daily chart every candle contains the closing time, so a trade lasts one candle; switch the closing time off to wait for a close above the entry. ${ALWAYS}`,
    problem: () => '',
    key: (S) => JSON.stringify(pick<WeakCloseParams>(S, WEAK_CLOSE_DEFAULTS)),
    run: (b, S, tf) => runWeakClose(b, pick<WeakCloseParams>(S, WEAK_CLOSE_DEFAULTS), tf),
    sells: weakCloseSells,
    waits: (x, S) => ['Last close at', Number.isFinite(closePlace(x)) ? `${closePlace(x).toFixed(0)} % of its candle (buys at ${S.limit} % or less)` : 'n/a'],
  });
}

function mount<S extends OvnUi>({ app, chart }: { app: OrderflowApp; chart: ChartView }, o: Def<S>): void {
  const { id, name } = o, title = name.toUpperCase();
  const S = chartTool<S>({ app, id, name, icon: o.icon, tip: o.tip, note: o.note, defaults: o.ui, groups: o.groups, perf: 'plain' });
  const run = toolCache<PctTrade[]>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const tf = app.cfg.timeframeMs || 60_000;
    const problem = o.problem(tf, S);
    if (problem) return drawNotice(g, tr, id, `${name}: ${problem}`);
    const cb = closedBars(app);
    if (!cb) return;
    const { bars, res } = run(`${o.key(S)}|${tf}|${cb.key}`, cb.bars, (b) => o.run(b, S, tf), (r, _b, li) => {
      const t = r[r.length - 1], sym = app.feed?.symbol ?? '';
      if (S.aIn && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: pctInText(name, t, sym, fmtP, o.sells(S)) });
      if (S.aOut && t?.exitI === li) app.pushEvent({ ts: Date.now(), level: 'info', text: pctOutText(name, t, sym, fmtP) });
    });
    const li = bars.length - 1, price = bars[li].c, st = pctStats(res), last = res[res.length - 1];
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      for (const t of res) {
        const out = t.exitI ?? li;
        if (out < w.i0 || t.i > w.i1) continue;
        const pct = t.pct ?? (price / t.entry - 1) * 100, col = pct >= 0 ? S.cBull : S.cBear;
        g.strokeStyle = col;
        g.lineWidth = 2;
        g.setLineDash(t.exitI === undefined ? [5, 4] : []);
        g.beginPath();
        g.moveTo(w.X(t.i), tr.pToY(t.entry));
        g.lineTo(w.X(out), tr.pToY(t.exit ?? price));
        g.stroke();
        g.setLineDash([]);
        arrow(g, tr, w, bars, t.i, 1, S.cBull);
        // No room for the numbers on a zoomed-out chart when trades are only a few bars apart.
        if (w.inView(out) && (w.bw >= 5 || (out - t.i) * w.bw > 60)) note(g, `${t.exitI === undefined ? 'open ' : ''}${signedPct(pct)}`, w.X(out), tr.pToY(bars[out].h) - 4, col, 'center');
      }
    });
    if (S.table) {
      const open = last && last.exitI === undefined ? last : undefined;
      drawTable(g, tr, id, title, [
        ['Position', open ? 'Long' : 'Flat', open ? S.cBull : undefined],
        open ? ['Bought at', fmtP(open.entry)] : ['Last trade', last?.pct === undefined ? 'n/a' : signedPct(last.pct), last?.pct === undefined ? undefined : last.pct >= 0 ? S.cBull : S.cBear],
        open ? ['Now', signedPct((price / open.entry - 1) * 100), price >= open.entry ? S.cBull : S.cBear] : o.waits(bars[li], S),
      ]);
    }
    drawPerfPanel(g, tr, id, title, perfOf(res, () => res.filter((t) => t.pct !== undefined).map((t) => ({ dir: 1 as const, win: t.pct === 0 ? undefined : t.pct! > 0 }))), {
      extra: st.closed ? [['AVERAGE A TRADE', signedPct(st.avg)], ['SUM OF RESULTS', signedPct(st.total)], ['WORST TRADE', signedPct(st.worst)]] : [],
      visible: () => S.enabled,
    });
  };
}
