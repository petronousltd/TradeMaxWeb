/**
 * EMA Cross Swing, Always Long (src/indicators/swingStop.ts) and Coin Flip (src/indicators/coinFlip.ts) on the chart —
 * Indicators & Strategies → Flow & Reversal. Ports of the user's Python strategies: the EMAs, entries, stop / target
 * lines and a status table.
 *
 * Usage (main.ts): mountSwingStops({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar, Trade } from '../indicators/barTools';
import { COIN_FLIP_DEFAULTS, coinFlipProblem, type CoinFlipParams, runCoinFlip } from '../indicators/coinFlip';
import { ALWAYS_LONG_DEFAULTS, type AlwaysLongParams, EMA_SWING_DEFAULTS, type EmaSwingParams, runSwingStop } from '../indicators/swingStop';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartView } from './chart';
import { chartTool, closedBars, curve, drawNotice, drawTable, inPlot, pick, toolCache, type ToolField, type ToolGroups, tradeMarks, tradeOutText, tradePanel, tradeText, viewOf } from './chartTool';
import { evenRate } from './orbBreakMount';
import { dirOf } from './perfPanel';

interface View {
  enabled: boolean;
  table: boolean;
  aIn: boolean;
  aOut: boolean;
  cBull: string;
  cBear: string;
}
export type EmaSwingUi = EmaSwingParams & View & { cFast: string; cSlow: string };
export type AlwaysLongUi = AlwaysLongParams & View;
export type CoinFlipUi = CoinFlipParams & View;
const VIEW: View = { enabled: false, table: true, aIn: true, aOut: true, cBull: '#26a69a', cBear: '#ef5350' };
export const EMA_SWING_UI: EmaSwingUi = { ...EMA_SWING_DEFAULTS, ...VIEW, cFast: '#ffb300', cSlow: '#5c6bc0' };
export const ALWAYS_LONG_UI: AlwaysLongUi = { ...ALWAYS_LONG_DEFAULTS, ...VIEW };
export const COIN_FLIP_UI: CoinFlipUi = { ...COIN_FLIP_DEFAULTS, ...VIEW };

type Shared = AlwaysLongParams & View;
const STOP: ToolField<Shared>[] = [{ k: 'left', label: 'Bars before a swing', num: [1, 50, 1] }, { k: 'right', label: 'Bars after a swing', num: [1, 50, 1] }];
const RULES: ToolField<Shared>[] = [{ k: 'rr', label: 'Target × risk', num: [0.1, 100, 'any'] }, { k: 'perDay', label: 'Entries a day (0 = no limit)', num: [0, 100, 1] }];
const LOOK: ToolField<View>[] = [{ k: 'aIn', label: 'Alert on entries', type: 'check' }, { k: 'aOut', label: 'on exits', type: 'check' }, { k: 'table', label: 'Status table', type: 'check' }, { k: 'cBull', label: 'Bull', type: 'color' }, { k: 'cBear', label: 'Bear', type: 'color' }];
export const EMA_SWING_GROUPS: ToolGroups<EmaSwingUi> = [
  ['Cross', [{ k: 'fast', label: 'Fast EMA', num: [2, 400, 1] }, { k: 'slow', label: 'Slow EMA', num: [2, 400, 1] }]],
  ['Stop at the latest swing', STOP],
  ['Rules', [...RULES, { k: 'timed', label: 'Close at a set time', type: 'check' }, { k: 'flat', label: 'New York time', type: 'time' }]],
  ['Alerts and view', [...LOOK, { k: 'cFast', label: 'Fast', type: 'color' }, { k: 'cSlow', label: 'Slow', type: 'color' }]],
];
export const ALWAYS_LONG_GROUPS: ToolGroups<AlwaysLongUi> = [
  ['Stop at the latest swing low', STOP],
  ['Rules', RULES],
  ['Alerts and view', LOOK],
];
export const COIN_FLIP_GROUPS: ToolGroups<CoinFlipUi> = [
  ['Side: long when the stochastic is 50 or more', [{ k: 'len', label: '%K length', num: [2, 200, 1] }, { k: 'smooth', label: 'Smoothing', num: [1, 50, 1] }]],
  ['Stop and target', [{ k: 'sl', label: 'Stop % of price', num: [0.01, 50, 'any'] }, { k: 'tp', label: 'Target % of price', num: [0.01, 100, 'any'] }]],
  ['Alerts and view', LOOK],
];
export const COIN_FLIP_TAIL = 'side from the stochastic';
export const EMA_SWING_TAIL = 'EMA cross, stop at the latest swing', ALWAYS_LONG_TAIL = 'no signal, stop at the latest swing low';

interface Tool<P, R> {
  id: string;
  name: string;
  icon: string;
  tip: string;
  note: string;
  /** End of the entry alert. */
  tail: string;
  run: (b: Bar[], p: P, tf: number) => R;
  /** Why these settings cannot be used; '' when they can. */
  problem?: (p: P) => string;
  /** Target in units of the risk. */
  rr: (p: P) => number;
  timed?: (p: P) => boolean;
  lines?: (r: R, S: P) => Array<[values: number[], colour: string]>;
  /** First table row, and the last one while flat. */
  head?: (r: R, p: P, li: number) => [name: string, value: string, dir: number];
  waits: string;
}
const ALWAYS = 'One trade at a time. No spread or commission in the record. Closed bars only; nothing is traded, not advice.';

export function mountSwingStops(ctx: { app: OrderflowApp; chart: ChartView }): void {
  mount<EmaSwingParams, EmaSwingUi, ReturnType<typeof runSwingStop>>(ctx, {
    run: runSwingStop, rr: (p) => p.rr, timed: (p) => p.timed, waits: 'waits for a cross',
    lines: (r, S) => [[r.fast, (S as EmaSwingUi).cFast], [r.slow, (S as EmaSwingUi).cSlow]],
    head: (r, p, li) => {
      const gap = r.fast[li] - r.slow[li];
      return [`EMA ${p.fast} / ${p.slow}`, Number.isFinite(gap) ? (gap > 0 ? 'Fast above' : 'Fast below') : 'n/a', gap];
    },
    id: 'ema-cross-swing', name: 'EMA Cross Swing', icon: '✂️', tail: EMA_SWING_TAIL,
    tip: 'EMA cross with the stop at the latest swing, closed the same day.',
    note: `Long when the fast EMA crosses above the slow one, short when it crosses below. The stop is the latest swing low (high for shorts), or the entry candle's own low or high when that swing is on the wrong side of price. Target 2 × the risk by default. A trade still open at the closing time is closed at that candle's close; one opened after it runs until the next day's. ${ALWAYS}`,
  }, EMA_SWING_DEFAULTS, EMA_SWING_UI, EMA_SWING_GROUPS);
  mount<AlwaysLongParams, AlwaysLongUi, ReturnType<typeof runSwingStop>>(ctx, {
    run: runSwingStop, rr: (p) => p.rr, waits: 'buys at the next close',
    id: 'always-long', name: 'Always Long', icon: '♾️', tail: ALWAYS_LONG_TAIL,
    tip: 'buys again at every close while flat: a yardstick, not a signal.',
    note: `Buys at the close whenever there is no open trade, with the stop at the latest swing low (or the candle's own low). It has no entry signal, so use it as a yardstick: a strategy with a similar stop and target should do better than this. It is long nearly all the time and alerts often. ${ALWAYS}`,
  }, ALWAYS_LONG_DEFAULTS, ALWAYS_LONG_UI, ALWAYS_LONG_GROUPS);
  mount<CoinFlipParams, CoinFlipUi, ReturnType<typeof runCoinFlip>>(ctx, {
    run: runCoinFlip, problem: coinFlipProblem, rr: (p) => p.tp / p.sl, waits: 'enters at the next close',
    head: (r, p, li) => [`Stochastic %K ${p.len}`, Number.isFinite(r.k[li]) ? r.k[li].toFixed(0) : 'n/a', r.k[li] >= 50 ? 1 : -1],
    id: 'coin-flip', name: 'Coin Flip', icon: '🪙', tail: COIN_FLIP_TAIL,
    tip: 'always in a trade, long or short by a very fast stochastic: a yardstick, not a signal.',
    note: `Whenever there is no trade it opens one at the close: long when the stochastic %K is 50 or more, short below it, and always long on the first candle from 18:00 New York. With a stop and target of the same size it needs more than 50 % winners after costs, which a coin does not give. It skips an entry when the stop is smaller than a quarter of the ATR. ${ALWAYS}`,
  }, COIN_FLIP_DEFAULTS, COIN_FLIP_UI, COIN_FLIP_GROUPS);
}

function mount<P extends object, S extends P & View, R extends { trades: Trade[] }>({ app, chart }: { app: OrderflowApp; chart: ChartView }, o: Tool<P, R>, defaults: P, ui: S, groups: ToolGroups<S>): void {
  const { id, name } = o, title = name.toUpperCase();
  const S = chartTool<S>({ app, id, name, icon: o.icon, tip: o.tip, note: o.note, defaults: ui, groups, perf: true });
  const run = toolCache<R>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = pick<P>(S, defaults), tf = app.cfg.timeframeMs || 60_000;
    const problem = o.problem?.(p);
    if (problem) return drawNotice(g, tr, id, `${name}: ${problem}`);
    const cb = closedBars(app);
    if (!cb) return;
    const { bars, res } = run(`${JSON.stringify(p)}|${tf}|${cb.key}`, cb.bars, (b) => o.run(b, p, tf), (r, b, li) => {
      const sym = app.feed?.symbol ?? '';
      // An exit and the next entry can fall on the same bar.
      for (const t of r.trades.slice(-2)) {
        if (S.aOut && t.exitI === li) app.pushEvent({ ts: Date.now(), level: 'info', text: tradeOutText(name, t, sym, fmtP(b[li].c)) });
        if (S.aIn && t.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: tradeText(name, t, sym, fmtP, o.tail) + dirSuffix(dirOf(id), t) });
      }
    });
    const li = bars.length - 1;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      for (const [v, col] of o.lines?.(res, S) ?? []) curve(g, tr, w, v, col, 1.5);
      tradeMarks(g, tr, w, id, res.trades, bars, S.cBull, S.cBear);
    });
    if (S.table) {
      const t = res.trades[res.trades.length - 1], now = t && t.exitI === undefined ? t : undefined, head = o.head?.(res, p, li);
      drawTable(g, tr, id, title, [
        ...(head ? [[head[0], head[1], head[2] > 0 ? S.cBull : S.cBear] as const] : []),
        ['Open trade', now ? (now.dir === 1 ? 'Long' : 'Short') : 'Flat', now ? (now.dir === 1 ? S.cBull : S.cBear) : undefined],
        now ? ['Stop / target', `${fmtP(now.stop)} / ${fmtP(now.target)}`] : ['Now', o.waits],
      ]);
    }
    tradePanel(g, tr, app, id, title, res, bars, res.trades, () => S.enabled, [o.timed?.(p) ? ['CLOSED BY TIME', String(res.trades.filter((t) => t.timed).length)] : ['NEEDS TO BREAK EVEN', `${evenRate(o.rr(p)).toFixed(0)}% wins`]]);
  };
}
