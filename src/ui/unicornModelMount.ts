/**
 * Unicorn Model on the chart — Indicators & Strategies → ICT / SMC → ICT models. Draws src/indicators/unicornModel.ts:
 * the four points, the breaker with its overlapping gap, the swept higher-timeframe level, standard deviations,
 * liquidity, the higher-timeframe candles beside the chart and the limit trades with their record.
 *
 * Usage (main.ts): mountUnicornModel({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { DAY, HOUR, MIN, TF_MONTH, TF_WEEK, tfLabel } from '../core/timeframes';
import { amdEnd, amdSlot } from '../indicators/amdModel';
import { inHours, nyDay } from '../indicators/barTools';
import { deviation, htfBias, runUnicornModel, UNI_DEFAULTS, UNI_MACROS, uniDay, type UniForming, uniHtf, type UniModel, type UniParams, uniProblem, type UniResult, type UniTrade } from '../indicators/unicornModel';
import { dirSuffix } from '../notify/dirAlert';
import { timeLeft, withLive } from './amdModelMount';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, closedBars, drawNotice, drawTable, hLine, inPlot, note, pick, toBar, toolCache, type ToolGroups, tradeMarks, tradeOutText, tradePanel, tradeText, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { dayKindOf } from './sourceCandles';

const ID = 'unicorn-model', NAME = 'Unicorn Model';
const HTFS = [[0, 'Auto (paired with the chart)'], [5 * MIN, '5m'], [15 * MIN, '15m'], [20 * MIN, '20m'], [30 * MIN, '30m'], [HOUR, '1h'], [4 * HOUR, '4h'], [8 * HOUR, '8h'], [9 * HOUR, '9h'], [12 * HOUR, '12h'], [DAY, '1D'], [2 * DAY, '2D'], [3 * DAY, '3D'], [TF_WEEK, '1W'], [2 * TF_WEEK, '2W'], [3 * TF_WEEK, '3W'], [TF_MONTH, '1M'], [2 * TF_MONTH, '2M'], [3 * TF_MONTH, '3M'], [6 * TF_MONTH, '6M'], [12 * TF_MONTH, '12M']] as const;
export const uniTf = (tf: number): string => HTFS.find(([v]) => v && v === tf)?.[1] ?? tfLabel(tf);
export type UniUi = UniParams & { enabled: boolean; show: 'all' | 'open' | 'success' | 'invalid'; past: number; candles: number; offset: number; space: number; size: number } & Record<'labels' | 'zig' | 'sweeps' | 'failed' | 'twice' | 'sArea' | 'liquidity' | 'ltfGap' | 'ce' | 'htfGap' | 'hl' | 'oc' | 'nyOpen' | 'devs' | 'macroMarks' | 'marks' | 'table' | 'aForm' | 'aFill' | 'aOut' | 'aWait', boolean> & Record<'cBull' | 'cBear' | 'cBreak' | 'cZone' | 'cGap' | 'cUp' | 'cDown', string>;
export const UNI_UI: UniUi = {
  ...UNI_DEFAULTS, enabled: false, show: 'all', past: 2, candles: 4, offset: 60, space: 8, size: 18, labels: true, zig: true, sweeps: true, failed: false, twice: true, sArea: false, liquidity: true, ltfGap: true, ce: false, htfGap: true, hl: false, oc: false, nyOpen: false,
  devs: true, macroMarks: false, marks: true, table: true, aForm: true, aFill: true, aOut: true, aWait: false,
  cBull: '#26a69a', cBear: '#ff9800', cBreak: '#ef5350', cZone: '#26a69a', cGap: '#5b8cff', cUp: '#4caf50', cDown: '#9e9e9e',
};
export const UNI_GROUPS: ToolGroups<UniUi> = [
  ['Core', [{ k: 'show', label: 'Status', options: [['all', 'All'], ['open', 'Formation'], ['success', 'Success'], ['invalid', 'Invalidated']] }, { k: 'bias', label: 'Bias', options: [['both', 'Both'], ['bull', 'Bullish'], ['bear', 'Bearish']] }, { k: 'htf', label: 'Higher timeframe', options: HTFS }, { k: 'day', label: 'A day starts', options: [['auto', 'as the market does'], ['ny0', '00:00 New York'], ['ny18', '18:00 New York'], ['utc', '00:00 UTC']] }, { k: 'length', label: 'Length (higher-timeframe candles)', num: [2, 20, 1] }, { k: 'labels', label: 'Labels (C2, C3 …)', type: 'check' }, { k: 'past', label: 'Past models shown', num: [0, 50, 1] }, { k: 'cBull', label: 'Bullish', type: 'color' }, { k: 'cBear', label: 'Bearish', type: 'color' }]],
  ['Unicorn', [{ k: 'zigzag', label: 'Zigzag length', num: [1, 50, 1] }, { k: 'zig', label: 'Zigzag line', type: 'check' }, { k: 'gaps', label: 'Gaps', options: [['fvg', 'FVG'], ['both', 'FVG and inverted FVG']] }, { k: 'cBreak', label: 'Breaker before the break', type: 'color' }, { k: 'cZone', label: 'Breaker after it', type: 'color' }]],
  ['Sweeps', [{ k: 'sweeps', label: 'Sweep', type: 'check' }, { k: 'failed', label: 'Sweeps without a model', type: 'check' }, { k: 'twice', label: 'Double purge', type: 'check' }, { k: 'sArea', label: 'Sweep area', type: 'check' }]],
  ['Liquidity', [{ k: 'liquidity', label: 'Liquidity levels', type: 'check' }]],
  ['Filters (New York time; none = all day)', [{ k: 'asia', label: 'Asia 20:00–00:00', type: 'check' }, { k: 'london', label: 'London 02:00–05:00', type: 'check' }, { k: 'nyam', label: 'NY AM 09:30–11:00', type: 'check' }, { k: 'lunch', label: 'NY lunch 12:00–13:00', type: 'check' }, { k: 'nypm', label: 'NY PM 13:30–16:00', type: 'check' }, { k: 'custom', label: 'Custom', type: 'check' }, { k: 'hours', label: 'Custom hours', type: 'session' }, { k: 'macros', label: 'Only in macros', type: 'check' }, { k: 'macroMarks', label: 'Mark macros', type: 'check' }, { k: 'needHtf', label: 'Only at a higher-timeframe FVG', type: 'check' }]],
  ['Higher-timeframe candles', [{ k: 'candles', label: 'Candles', num: [0, 12, 1] }, { k: 'offset', label: 'Offset', num: [10, 400, 1] }, { k: 'space', label: 'Space', num: [0, 60, 1] }, { k: 'size', label: 'Size', num: [4, 60, 1] }, { k: 'htfGap', label: 'FVG', type: 'check' }, { k: 'nyOpen', label: 'True day open (00:00 New York)', type: 'check' }, { k: 'cUp', label: 'Rising', type: 'color' }, { k: 'cDown', label: 'Falling', type: 'color' }]],
  ['On the chart', [{ k: 'ltfGap', label: 'FVG', type: 'check' }, { k: 'ce', label: 'Middle of the FVG', type: 'check' }, { k: 'cGap', label: 'FVG colour', type: 'color' }, { k: 'hl', label: 'High / low of each higher-timeframe candle', type: 'check' }, { k: 'oc', label: 'Open / close of it', type: 'check' }]],
  ['Standard deviation', [{ k: 'devs', label: 'Show', type: 'check' }, { k: 'anchor', label: 'Anchor', options: [['body', 'Body'], ['wick', 'Wick']] }, { k: 'd1', label: '1st (0 = off)', num: [0, 20, 'any'] }, { k: 'd2', label: '2nd', num: [0, 20, 'any'] }, { k: 'd3', label: '3rd', num: [0, 20, 'any'] }, { k: 'd4', label: '4th', num: [0, 20, 'any'] }]],
  ['Trades', [{ k: 'marks', label: 'Show', type: 'check' }, { k: 'entry', label: 'Entry', options: [['edge', 'limit at the near edge of the overlap'], ['mid', 'limit in its middle'], ['market', 'at the close that forms the model']] }, { k: 'stopAt', label: 'Stop beyond', options: [['sweep', 'the sweep'], ['breaker', 'the breaker']] }, { k: 'pad', label: 'Room (× ATR)', num: [0, 5, 'any'] }, { k: 'target', label: 'Target', options: [['d1', '1st deviation'], ['d2', '2nd deviation'], ['d3', '3rd deviation'], ['d4', '4th deviation'], ['liq', 'nearest liquidity'], ['rr', 'reward : risk']] }, { k: 'rr', label: 'Reward : risk', num: [0.1, 50, 'any'] }, { k: 'minRr', label: 'Min reward : risk (0 = off)', num: [0, 20, 'any'] }, { k: 'valid', label: 'Order lasts (higher-timeframe candles)', num: [0, 50, 1] }]],
  ['Alerts', [{ k: 'aForm', label: 'Model formed', type: 'check' }, { k: 'aFill', label: 'Order filled', type: 'check' }, { k: 'aOut', label: 'Trade closed', type: 'check' }, { k: 'aWait', label: 'Sweep done, break missing (early)', type: 'check' }]],
  ['Dashboard', [{ k: 'table', label: 'Show', type: 'check' }]],
];

const side = (d: number) => (d === 1 ? 'bullish' : 'bearish');
const GREY = '#9aa0ad', RED = '#ef5350', GREEN = '#4caf50';
export const uniTail = (m: Pick<UniModel, 'dir' | 'gap' | 'sweep'>): string => `${side(m.dir)} unicorn: breaker + ${m.gap.kind} after a C${m.sweep.label} sweep`;
/** A formed model with its order; without one, the levels only. */
export const uniFormedText = (m: UniModel, sym: string, f: (v: number) => string): string =>
  m.order ? tradeText(NAME, { dir: m.dir, ...m.order }, sym, f, `${m.order.fillI === m.i ? '' : 'limit order, '}${uniTail(m)}`) : `${NAME} · ${uniTail(m)} · ${sym} · zone ${f(m.lo)} to ${f(m.hi)}, no order`;
export const uniFillText = (t: Pick<UniTrade, 'dir' | 'entry'>, sym: string, f: (v: number) => string): string => `${NAME} · ${t.dir === 1 ? 'long' : 'short'} filled · ${sym} · price ${f(t.entry)}`;
export const uniWaitText = (q: Pick<UniForming, 'dir' | 'level'>, f: (v: number) => string): string => `waits for a close ${q.dir === 1 ? 'above' : 'below'} ${f(q.level)}`;
/** Where the newest model stands, with its colour. */
export function uniStatus(m: UniModel): [text: string, colour: string] {
  if (m.status === 'success') return ['Success', GREEN];
  if (m.status === 'invalid') return ['Invalidated', RED];
  const o = m.order;
  return [o?.fillI !== undefined ? 'In the trade' : o && o.cancelI === undefined ? 'Formed, order waits' : 'Formed', GREY];
}

export function mountUnicornModel(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<UniUi>({
    app, id: ID, name: NAME, icon: '🦄', defaults: UNI_UI, groups: UNI_GROUPS, perf: true,
    tip: 'a breaker block that overlaps a fair value gap after a sweep of a higher-timeframe candle, with limit entries and deviations.',
    note: 'Bullish: 1 a low, 2 a swing high, 3 a lower low that takes the low of a recent higher-timeframe candle (C1), then a close above point 2. Points 1 to 2 are the breaker; where it overlaps the newest fair value gap of the up move is the unicorn. C2 = the next higher-timeframe candle made the sweep, C3 = the one after. Bearish = mirrored. The model forms at the close of the bar after the break, because the gap is complete only then. Deviations: 0 = point 2, 1 = the body at point 3, −1, −2 and so on beyond. Dotted lines = older highs (lows) nothing has taken yet. Success = the target was reached, invalidated = point 3 broke first. The orders are our own rules, the published description has none: a limit at the near edge of the overlap, stop beyond the sweep, target the 3rd deviation. Killzone and macro times are the usual ones, also our choice. Formed models never change; only point 4 follows its swing. No spread or commission in the record. Not advice.',
  });
  const run = toolCache<UniResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return undefined;
    const p = pick<UniParams>(S, UNI_DEFAULTS), tf = app.cfg.timeframeMs || 60_000, weekend = dayKindOf(app) === 'utc', sym = app.feed?.symbol ?? '';
    const got = run(`${JSON.stringify(p)}|${weekend}|${cb.key}`, cb.bars, (b) => runUnicornModel(b, tf, p, weekend), (r, _b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const m = r.models[r.models.length - 1], out = r.trades.slice(-2).find((t) => t.exitI === li), fill = r.trades[r.trades.length - 1], wait = r.forming.find((q) => q.p3 === li);
      if (S.aForm && m?.i === li) say('signal', uniFormedText(m, sym, fmtP) + (m.order ? dirSuffix(dirOf(ID), { dir: m.dir, ...m.order }) : ''));
      if (S.aFill && fill?.i === li && fill.model.i !== li) say('info', uniFillText(fill, sym, fmtP));
      if (S.aOut && out) say('info', tradeOutText(NAME, out, sym, fmtP(out.win ? out.target : out.stop)));
      if (S.aWait && wait) say('info', `${NAME} · ${side(wait.dir)} sweep · ${sym} · ${uniWaitText(wait, fmtP)}`);
    });
    const list = got.res.models.filter((m) => S.show === 'all' || m.status === S.show);
    return { ...got, p, tf, htf: uniHtf(p, tf), day: uniDay(p, weekend), weekend, models: list.slice(-1 - S.past) };
  };
  /** A model is drawn until it is decided, and a little further when that was at once. */
  const endOf = (m: UniModel, li: number) => Math.min(li, Math.max(m.doneI ?? li, m.i + 6));

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars), li = d.bars.length - 1;
      if (S.macroMarks && d.tf <= 15 * MIN) {
        const macros = UNI_MACROS.map(inHours);
        g.fillStyle = 'rgba(186,104,200,0.10)';
        for (let i = w.i0; i <= w.i1; i++) if (macros.some((m) => m(d.bars[i].t))) g.fillRect(w.X(i) - w.bw / 2, tr.priceTop ?? 0, w.bw, tr.priceBottom - (tr.priceTop ?? 0));
      }
      for (const m of d.models) {
        const x1 = w.X(endOf(m, li)) + w.bw / 2, hi = Math.max(m.a, m.b), lo = Math.min(m.a, m.b);
        if (x1 < 0 || w.X(m.p1) > tr.plotRight) continue;
        zone(g, tr, w.X(m.p1), w.X(m.brk), hi, lo, S.cBreak, 0.12);
        zone(g, tr, w.X(m.brk), x1, hi, lo, S.cZone, 0.12);
        if (S.ltfGap) zone(g, tr, w.X(m.gap.k), x1, m.gap.hi, m.gap.lo, S.cGap, 0.14);
        if (S.sArea) zone(g, tr, w.X(m.p3) - w.bw / 2, w.X(m.brk), Math.max(m.sweep.p, m.c), Math.min(m.sweep.p, m.c), '#ffffff', 0.08);
      }
    });
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    const { bars, res, p, htf } = d, li = bars.length - 1, K = res.candles, problem = uniProblem(d.tf, htf), all = app.fp!.bars as FootprintBar[], live = toBar(all[all.length - 1]);
    if (problem) drawNotice(g, tr, ID, `${NAME}: ${problem}`);
    else if (K.length < 3) drawNotice(g, tr, ID, `${NAME}: the chart holds ${K.length} ${uniTf(htf)} candle${K.length === 1 ? '' : 's'}, it needs 3`);
    const last = d.models[d.models.length - 1];
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      const zig = (pts: Array<[number, number]>, c: string) => {
        g.strokeStyle = c;
        g.lineWidth = 2;
        g.beginPath();
        pts.forEach(([i, v], n) => (n ? g.lineTo(w.X(i), tr.pToY(v)) : g.moveTo(w.X(i), tr.pToY(v))));
        g.stroke();
        g.lineWidth = 1;
      };
      if (S.hl || S.oc)
        for (const k of K) {
          const x0 = w.X(k.from) - w.bw / 2, x1 = w.X(k.to) + w.bw / 2;
          if (S.hl) for (const v of [k.h, k.l]) hLine(g, tr, x0, x1, v, '#8a8f9c', 1, [1, 3]);
          if (S.oc) for (const v of [k.o, k.c]) hLine(g, tr, x0, x1, v, '#8a8f9c', 1, [5, 4]);
        }
      if (S.failed) for (const q of res.failed) hLine(g, tr, w.X(q.from), w.X(q.to), q.p, '#6b7080', 1, [2, 3]);
      if (S.nyOpen) {
        let i = li;
        while (i > 0 && nyDay(bars[i - 1].t) === nyDay(bars[li].t)) i--;
        if (i > 0) {
          hLine(g, tr, w.X(i), w.X(li) + w.bw / 2, bars[i].o, '#ba68c8', 1, [2, 2]);
          note(g, 'day open', w.X(i) + 2, tr.pToY(bars[i].o), '#ba68c8', 'left');
        }
      }
      for (const m of d.models) {
        const e = endOf(m, li), x1 = w.X(e) + w.bw / 2, c = m.dir === 1 ? S.cBull : S.cBear, [, sc] = uniStatus(m), y3 = tr.pToY(m.c) + m.dir * 14;
        if (x1 < 0 || w.X(m.sweep.from) > tr.plotRight) continue;
        if (S.zig) zig([[m.p1, m.a], [m.p2, m.b], [m.p3, m.c], [m.p4, m.dir === 1 ? bars[m.p4].h : bars[m.p4].l]], c);
        if (S.labels) note(g, `C${m.sweep.label}`, w.X(m.p3), y3, sc, 'center');
        if (S.sweeps) {
          const to = w.X(Math.max(K[m.sweep.c1 + m.sweep.label - 1].to, m.p3)) + w.bw / 2;
          hLine(g, tr, w.X(m.sweep.from), to, m.sweep.p, '#c5c9d3');
          if (S.twice && m.sweep.twice) {
            hLine(g, tr, w.X(m.sweep.twice.from), to, m.sweep.twice.p, '#c5c9d3', 1, [5, 4]);
            note(g, 'double purge', to + 4, tr.pToY(m.sweep.twice.p), '#c5c9d3', 'left');
          }
        }
        if (S.ltfGap && S.ce) hLine(g, tr, w.X(m.gap.k), x1, (m.gap.hi + m.gap.lo) / 2, S.cGap, 1, [4, 4]);
        note(g, `+ Unicorn${m.gap.kind === 'IFVG' ? ' (IFVG)' : ''}`, x1 - 4, tr.pToY((m.hi + m.lo) / 2), '#ffffff', 'right');
        if (S.liquidity) for (const q of m.liq) hLine(g, tr, w.X(m.i), w.X(q.taken ?? li) + (q.taken === undefined ? w.bw / 2 : 0), q.p, '#c5c9d3', 1, [1, 3]);
        // One scale of deviations is enough: that of the newest model.
        if (S.devs && m === last)
          for (const n of [1, 0, ...[p.d1, p.d2, p.d3, p.d4].filter((v) => v > 0).map((v) => -v)]) {
            const y = deviation(m, -n), x = w.X(m.p3) - 8;
            hLine(g, tr, x - 8, x + 8, y, '#c5c9d3');
            note(g, String(n), x + 12, tr.pToY(y), '#c5c9d3', 'left');
          }
        const o = m.order;
        if (S.marks && o && o.fillI === undefined && o.cancelI === undefined && !dirFlipped(ID)) {
          hLine(g, tr, w.X(m.i), w.X(li) + 40, o.entry, c, 1, [6, 3]);
          note(g, `${m.dir === 1 ? 'buy' : 'sell'} limit ${fmtP(o.entry)}`, w.X(li) + 44, tr.pToY(o.entry), c, 'left');
        }
      }
      for (const q of res.forming) {
        if (S.show !== 'all' && S.show !== 'open') continue;
        const v = (i: number, high: boolean) => (high ? bars[i].h : bars[i].l);
        zig([[q.p1, v(q.p1, q.dir === -1)], [q.p2, v(q.p2, q.dir === 1)], [q.p3, v(q.p3, q.dir === -1)]], GREY);
        hLine(g, tr, w.X(q.p2), w.X(li) + w.bw / 2, q.level, GREY, 1, [5, 4]);
      }
      if (S.marks) tradeMarks(g, tr, w, ID, res.trades, bars, S.cZone, S.cBreak);

      // Higher-timeframe candles right of the last bar, at the edge when there is no room.
      if (!S.candles || !K.length || w.X(li) > tr.plotRight) return;
      const same = amdSlot(live.t, htf, d.day, d.weekend) === amdSlot(bars[li].t, htf, d.day, d.weekend);
      const list = K.map((k, n) => ({ n, ...(n === K.length - 1 ? withLive(k, live, same) : k) }));
      if (!same) list.push({ n: K.length, ...withLive(K[K.length - 1], live, false) });
      const shown = list.slice(-S.candles), step = S.size + S.space, first = Math.min(w.X(li) + S.offset, tr.plotRight - shown.length * step), X = (n: number) => first + (n - shown[0].n) * step + S.size / 2, y = (v: number) => tr.pToY(v), right = first + shown.length * step;
      if (S.htfGap && last?.htfGap) {
        zone(g, tr, Math.max(first - 6, X(last.htfGap.k)), right, last.htfGap.hi, last.htfGap.lo, S.cGap, 0.14);
        note(g, `${uniTf(htf)} FVG`, right, y(last.htfGap.hi) + 8, S.cGap, 'right');
      }
      for (const k of shown) {
        const x = X(k.n);
        g.fillStyle = '#8a8f9c';
        g.fillRect(x - 0.5, y(k.h), 1, y(k.l) - y(k.h));
        g.fillStyle = k.c >= k.o ? S.cUp : S.cDown;
        g.fillRect(x - S.size / 2, y(Math.max(k.o, k.c)), S.size, Math.max(1, y(Math.min(k.o, k.c)) - y(Math.max(k.o, k.c))));
      }
      if (last && S.sweeps && last.sweep.c1 >= shown[0].n) hLine(g, tr, X(last.sweep.c1), right, last.sweep.p, '#c5c9d3');
      note(g, `${uniTf(d.tf)} – ${uniTf(htf)}`, (first + right) / 2, y(Math.max(...shown.map((k) => k.h))) - 12, '#ffffff', 'center');
    });
    if (problem) return;
    if (S.table) {
      const wait = res.forming[res.forming.length - 1], now = app.replaying ? bars[li].t + d.tf : Date.now(), bias = htfBias(K), m = res.models[res.models.length - 1], [text, col] = m ? uniStatus(m) : ['None yet', '#ffffff'];
      drawTable(g, tr, ID, 'UNICORN MODEL', [
        ['Pair', `${uniTf(d.tf)} – ${uniTf(htf)}`],
        ['Time left', timeLeft(amdEnd(live.t, htf, d.day, d.weekend) - now)],
        ['Bias', bias ? (bias === 1 ? 'Bullish' : 'Bearish') : 'Neutral', bias === 1 ? S.cBull : bias === -1 ? S.cBear : '#ffffff'],
        ['Last model', m ? `${m.dir === 1 ? 'Bullish' : 'Bearish'} C${m.sweep.label}` : '–', m ? (m.dir === 1 ? S.cBull : S.cBear) : '#ffffff'],
        ['Status', text, col],
        ...(wait ? [['Forming', `${side(wait.dir)}, ${uniWaitText(wait, fmtP)}`, GREY]] as const : []),
      ]);
    }
    const done = res.models.filter((m) => m.status !== 'open');
    tradePanel(g, tr, app, ID, 'UNICORN MODEL', res, bars, res.trades, () => S.enabled, [['MODELS AT TARGET', done.length ? `${done.filter((m) => m.status === 'success').length} of ${done.length}` : '–']]);
  };
}
