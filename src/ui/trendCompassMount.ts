/**
 * Trend Compass on the chart — Indicators & Strategies → Flow & Reversal → Reversal & momentum. Draws
 * src/indicators/trendCompass.ts: signals, coloured candles, trend line, ranges and the small dashboard; the reactor band
 * and the wave bands are off at first.
 *
 * Usage (main.ts): mountTrendCompass({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { CANDLE_LABEL } from '../indicators/candlePatterns';
import { type Band, COMPASS_DEFAULTS, type CompassParams, type CompassResult, type CompassSignal, type CompassTrade, runTrendCompass } from '../indicators/trendCompass';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { alpha, bracket, chartTool, closedBars, cross, curve, drawNotice, drawTable, inPlot, note, paintBar, pick, ribbon, tag, toolCache, type ToolGroups, tradePanel, viewOf } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';

const ID = 'trend-compass', NAME = 'Trend Compass';
export type CompassUi = CompassParams & { enabled: boolean; paint: 'gradient' | 'classic' | 'off' } & Record<'signals' | 'line' | 'ranges' | 'reactor' | 'wave' | 'checks' | 'marks' | 'table' | 'aIn' | 'aOut' | 'aTrend' | 'aCandle', boolean> & Record<'cBull' | 'cBear' | 'cMid', string>;
export const COMPASS_UI: CompassUi = {
  ...COMPASS_DEFAULTS, enabled: false, paint: 'gradient', signals: true, line: true, ranges: true, reactor: false, wave: false, checks: true, marks: false, table: true, aIn: true, aOut: true, aTrend: false, aCandle: false,
  cBull: '#2fdc3a', cBear: '#f23645', cMid: '#9c27b0',
};
export const COMPASS_GROUPS: ToolGroups<CompassUi> = [
  ['Signals', [{ k: 'mode', label: 'Kind', options: [['trend', 'Trend'], ['reversal', 'Reversal'], ['off', 'Off']] }, { k: 'tuning', label: 'Tuning (lower = more signals)', num: [4, 100, 1] }, { k: 'auto', label: 'Auto: best tuning so far', type: 'check' }, { k: 'room', label: 'Distance to turn (× ATR 50)', num: [0, 10, 'any'] }, { k: 'only', label: 'Take', options: [['all', 'All'], ['strong', 'Strong only (with the trend line)']] }]],
  ['Exit (record)', [{ k: 'stop', label: 'Stop (× ATR 14)', num: [0.1, 20, 'any'] }, { k: 'exit', label: 'Exit', options: [['rr', 'Target, or the opposite signal'], ['signal', 'Opposite signal only']] }, { k: 'rr', label: 'Target (× risk)', num: [0.1, 50, 'any'] }]],
  ['Trend line', [{ k: 'lineLen', label: 'Length (bars)', num: [4, 400, 1] }, { k: 'lineAtr', label: 'Distance (× ATR 100)', num: [0, 20, 'any'] }]],
  ['Alerts', [{ k: 'aIn', label: 'Signal', type: 'check' }, { k: 'aOut', label: 'Trade closed', type: 'check' }, { k: 'aTrend', label: 'Trend line turns', type: 'check' }, { k: 'aCandle', label: 'Candle formation', type: 'check' }]],
  ['Show', [{ k: 'signals', label: 'Signals', type: 'check' }, { k: 'paint', label: 'Candle colours', options: [['gradient', 'Gradient'], ['classic', 'Up / down'], ['off', 'Off']] }, { k: 'line', label: 'Trend line', type: 'check' }, { k: 'ranges', label: 'Ranges', type: 'check' }, { k: 'reactor', label: 'Reactor band', type: 'check' }, { k: 'wave', label: 'Wave bands', type: 'check' }, { k: 'checks', label: 'Candle formations (✓)', type: 'check' }, { k: 'marks', label: 'Stop and target lines', type: 'check' }, { k: 'table', label: 'Dashboard', type: 'check' }, { k: 'cBull', label: 'Up', type: 'color' }, { k: 'cBear', label: 'Down', type: 'color' }, { k: 'cMid', label: 'Between', type: 'color' }]],
];
export const compassTail = (s: Pick<CompassSignal, 'strong' | 'tuning'>): string => `${s.strong ? 'strong, with the trend line' : 'against the trend line'} · tuning ${s.tuning}`;
export const compassEntryText = (t: CompassTrade, sym: string, f: (v: number) => string): string => `${NAME} · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)}${Number.isFinite(t.target) ? ` · TP ${f(t.target)}` : ''} · ${compassTail(t.signal)}`;
export const compassOutText = (t: CompassTrade, sym: string, f: (v: number) => string, close: number): string => `${NAME} · ${t.dir === 1 ? 'long' : 'short'} closed (${t.timed ? 'opposite signal' : t.win ? 'target' : 'stop'}) · ${sym} ${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(2)}R · price ${f(t.timed ? close : t.win ? t.target : t.stop)}`;
/** Words for the two scores of the dashboard. */
export const scoreWord = (v: number): string => (!Number.isFinite(v) ? '–' : `${v.toFixed(1)} ${v >= 7 ? 'bullish' : v <= 3 ? 'bearish' : 'mixed'}`);
export const rangeWord = (v: number): string => (!Number.isFinite(v) ? '–' : `${v.toFixed(1)} ${v >= 6.5 ? 'ranging' : v <= 3.5 ? 'trending' : 'between'}`);
const mix = (a: string, b: string, t: number): string => `#${[1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - t) + parseInt(b.slice(i, i + 2), 16) * t).toString(16).padStart(2, '0')).join('')}`;

export function mountTrendCompass(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<CompassUi>({
    app, id: ID, name: NAME, icon: '🧭', defaults: COMPASS_UI, groups: COMPASS_GROUPS, perf: true,
    tip: 'trend or reversal signals, a trend line, a score from 0 to 10, a ranging score, ranges and candle formations.',
    note: 'Trend signals: a close clearly beyond a smoothed price turns the side. "Strong" = in the direction of the trend line. Score: ten trend checks, 0 = all bearish, 10 = all bullish. Ranging: 10 = quiet and going nowhere, 0 = trending. Best tuning: the one with the highest result on the loaded candles, which says little about the next ones; "Auto" uses at each bar only what was known by then, so old signals never move. Ranges: volume-weighted mean of 50 bars with two deviations. Our own build: the original toolkit is paid and closed. The signals and the trend line were fitted to its one published picture (Bitcoin 4h, 2023) and give its nine signals and six trend turns, plus one signal it does not show; its scores, ranges, reactor, waves and candle marks have no published formula, so ours will differ. The stop and the 2R target are ours too. In our tests without costs on 9000 candles of 4h: Bitcoin +18R, Ether +13R, Solana −9R; Auto did worse on Bitcoin and Ether. Not advice.',
  });
  const run = toolCache<CompassResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return undefined;
    const p = pick<CompassParams>(S, COMPASS_DEFAULTS), sym = app.feed?.symbol ?? '';
    return run(`${JSON.stringify(p)}|${cb.key}`, cb.bars, (b) => runTrendCompass(b, p), (r, b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const t = r.trades[r.trades.length - 1], c = r.candles[r.candles.length - 1];
      if (S.aOut) for (const q of r.trades.slice(-4)) if (q.exitI === li) say('info', compassOutText(q, sym, fmtP, b[li].c));
      if (S.aTrend && r.trend[li] && r.trend[li - 1] && r.trend[li] !== r.trend[li - 1]) say('info', `${NAME} · trend line turns ${r.trend[li] === 1 ? 'up' : 'down'} · ${sym} · price ${fmtP(b[li].c)}`);
      if (S.aCandle && c?.i === li) say('info', `${NAME} · candle formation · ${sym} · ${CANDLE_LABEL[c.name][c.dir === 1 ? 0 : 1]}`);
      if (S.aIn && t?.i === li) say('signal', compassEntryText(t, sym, fmtP) + dirSuffix(dirOf(ID), { ...t, target: Number.isFinite(t.target) ? t.target : undefined }));
    });
  };
  const colour = (v: number) => (v >= 0 ? mix(S.cMid, S.cBull, v) : mix(S.cMid, S.cBear, -v));

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars), { res } = d, side = (q: Band) => (i: number) => (q.dir[i] === 1 ? S.cBull : q.dir[i] === -1 ? S.cBear : '#9e9e9e');
      if (S.reactor) ribbon(g, tr, w, res.reactor.up, res.reactor.lo, side(res.reactor), 0.16, 1, 1, 0.6);
      if (S.wave) {
        for (const e of [res.wave.up, res.wave.lo]) ribbon(g, tr, w, e[0], e[1], () => (e === res.wave.up ? S.cBear : S.cBull), 0.1, 1, 1, 0.4);
        curve(g, tr, w, res.wave.mid, alpha('#ffffff', 0.35));
      }
      if (S.ranges)
        for (const v of [res.ranges.up, res.ranges.mid, res.ranges.lo])
          for (const dir of [1, -1, 0] as const) curve(g, tr, w, v, alpha(dir === 1 ? S.cBull : dir === -1 ? S.cBear : '#9e9e9e', 0.4), 1.5, (i) => res.ranges.dir[i] !== dir);
    });
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    const { bars, res } = d, li = bars.length - 1;
    if (li < 113) drawNotice(g, tr, ID, `${NAME}: needs about 115 candles, ${li + 1} are loaded`);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.paint !== 'off') for (let i = Math.max(0, w.i0); i <= Math.min(li, w.i1); i++) paintBar(g, tr, bars[i], S.paint === 'gradient' ? colour(res.tilt[i]) : res.tilt[i] >= 0 ? S.cBull : S.cBear);
      if (S.line) for (const dir of [1, -1] as const) curve(g, tr, w, res.line, dir === 1 ? S.cBull : S.cBear, 2, (i) => res.trend[i] !== dir || res.trend[i - 1] !== dir);
      if (S.marks && !dirFlipped(ID))
        for (const t of res.trades) {
          if ((t.exitI ?? li) < w.i0 || t.i > w.i1) continue;
          bracket(g, tr, w, t, li, S.cBull, S.cBear);
          if (t.exitI !== undefined) cross(g, w.X(t.exitI), tr.pToY(t.timed ? bars[t.exitI].c : t.win ? t.target : t.stop), t.win ? S.cBull : S.cBear);
        }
      if (S.checks) for (const q of res.candles) if (w.inView(q.i)) note(g, '✓', w.X(q.i), tr.pToY(q.dir === 1 ? bars[q.i].l : bars[q.i].h) + q.dir * 9, q.dir === 1 ? '#7c8cff' : '#ff8a65', 'center');
      if (S.signals) for (const s of res.signals) if (w.inView(s.i)) tag(g, w.X(s.i), tr.pToY(s.dir === 1 ? bars[s.i].l : bars[s.i].h) + s.dir * 24, s.strong ? 'Strong' : s.dir === 1 ? 'Buy' : 'Sell', s.dir === 1 ? '#1b7f22' : '#8f1420');
    });
    if (S.table) {
      const s = res.signals[res.signals.length - 1], v = res.score[li], up = res.trend[li];
      drawTable(g, tr, ID, 'TREND COMPASS', [
        ['Last signal', s ? `${s.strong ? 'Strong ' : ''}${s.dir === 1 ? 'buy' : 'sell'} (${li - s.i}b ago)` : '–', !s ? '#ffffff' : s.dir === 1 ? S.cBull : S.cBear],
        ['Trend line', up === 1 ? 'Up' : up === -1 ? 'Down' : '–', up === 1 ? S.cBull : up === -1 ? S.cBear : '#ffffff'],
        ['Score', scoreWord(v), v >= 7 ? S.cBull : v <= 3 ? S.cBear : '#ffffff'],
        ['Ranging', rangeWord(res.ranging[li])],
        ['Best tuning', res.best ? `${res.best.tuning} (${res.best.r >= 0 ? '+' : ''}${res.best.r.toFixed(1)}R, ${res.best.trades} trades)` : '–'],
      ]);
    }
    if (S.mode !== 'off') tradePanel(g, tr, app, ID, 'TREND COMPASS', res, bars, res.trades, () => S.enabled);
  };
}
