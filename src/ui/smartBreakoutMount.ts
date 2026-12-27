/**
 * Smart Breakout on the chart — Indicators & Strategies → Flow & Reversal → Reversal & momentum. Draws
 * src/indicators/smartBreakout.ts: the squeeze while it runs, the broken range with its edge, length and width, the
 * graded breakout, the entry price and the trailing stop.
 *
 * Usage (main.ts): mountSmartBreakout({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { BREAK_DEFAULTS, type Breakout, type BreakParams, type BreakResult, type BreakTrade, type Miss, runSmartBreakout } from '../indicators/smartBreakout';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, cross, drawNotice, drawTable, hLine, HTF_OPTIONS, inPlot, note, paintBar, pick, tag, toBar, toolCache, type ToolGroups, tradePanel, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { chartVolume, higherCandles, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'smart-breakout', NAME = 'Smart Breakout';
export type BreakUi = BreakParams & { enabled: boolean; src: VolumeSource; custom: string; past: number } & Record<'grades' | 'boxes' | 'entry' | 'marks' | 'candles' | 'table' | 'aBreak' | 'aOut' | 'aSqueeze', boolean> & Record<'cBull' | 'cBear' | 'cAccent', string>;
export const BREAK_UI: BreakUi = {
  ...BREAK_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', past: 10, grades: true, boxes: true, entry: true, marks: true, candles: false, table: true, aBreak: true, aOut: true, aSqueeze: false,
  cBull: '#2f6fed', cBear: '#e5484d', cAccent: '#ff9800',
};
export const BREAK_GROUPS: ToolGroups<BreakUi> = [
  ['Squeeze', [{ k: 'lookback', label: 'Lookback (bars)', num: [2, 200, 1] }, { k: 'pct', label: 'Percentile of the last 100', num: [1, 100, 'any'] }, { k: 'maxRange', label: 'Max range (× ATR)', num: [0.5, 50, 'any'] }, { k: 'minRange', label: 'Min range (× ATR, 0 = off)', num: [0, 20, 'any'] }, { k: 'minBars', label: 'Min bars', num: [1, 100, 1] }, { k: 'expiry', label: 'Expires after (bars, 0 = off)', num: [0, 500, 1] }]],
  ['Breakout', [{ k: 'body', label: 'Min body (× ATR)', num: [0, 10, 'any'] }, { k: 'vol', label: 'Min volume (× average)', num: [0, 20, 'any'] }, { k: 'maxBar', label: 'Max candle (× ATR, 0 = off)', num: [0, 20, 'any'] }, { k: 'grading', label: 'Grade from', options: [['five', 'volume, body, wick, length, delta'], ['first', 'volume, body, delta (first version)']] }, { k: 'minGrade', label: 'Min grade', options: [['A', 'A only'], ['B', 'A or B'], ['C', 'All']] }]],
  ['Trend filter', [{ k: 'trend', label: 'On', type: 'check' }, { k: 'trendTf', label: 'Timeframe', options: HTF_OPTIONS }, { k: 'trendLen', label: 'Average (candles)', num: [2, 400, 1] }, { k: 'slope', label: 'Slope over (candles)', num: [1, 100, 1] }]],
  ['Volatility filter', [{ k: 'regime', label: 'Trade in', options: [['off', 'any volatility'], ['nohigh', 'all but high'], ['normal', 'normal only']] }]],
  ['Exit', [{ k: 'exit', label: 'Exit', options: [['trail', 'Trailing stop'], ['off', 'Off (markers only)']] }, { k: 'stop', label: 'First stop (× ATR)', num: [0.1, 20, 'any'] }, { k: 'trail', label: 'Trail distance (× ATR)', num: [0.1, 50, 'any'] }]],
  ['Volume', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom market', type: 'market' }]],
  ['Alerts', [{ k: 'aBreak', label: 'Breakout', type: 'check' }, { k: 'aOut', label: 'Trailing stop hit', type: 'check' }, { k: 'aSqueeze', label: 'Squeeze ready', type: 'check' }]],
  ['Show', [{ k: 'boxes', label: 'Squeeze boxes', type: 'check' }, { k: 'grades', label: 'Grades', type: 'check' }, { k: 'entry', label: 'Entry price', type: 'check' }, { k: 'marks', label: 'Stop lines and results', type: 'check' }, { k: 'candles', label: 'Colour breakout candles', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'past', label: 'Setups shown', num: [1, 100, 1] }, { k: 'cBull', label: 'Up', type: 'color' }, { k: 'cBear', label: 'Down', type: 'color' }, { k: 'cAccent', label: 'Entry', type: 'color' }]],
];

export const breakCaption = (k: Pick<Breakout, 'bars' | 'width'>): string => `${k.bars}b / ${k.width.toFixed(1)}x ATR`;
export const breakTail = (k: Breakout): string => `grade ${k.grade} (${k.score.toFixed(0)} points), range of ${breakCaption(k)}`;
export const breakText = (k: Breakout, t: BreakTrade | undefined, close: number, sym: string, f: (v: number) => string): string =>
  t ? `${NAME} · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · ${breakTail(k)} · trailing stop, no fixed target` : `${NAME} · breakout ${k.dir === 1 ? 'up' : 'down'} · ${sym} · close ${f(close)} · ${breakTail(k)}`;
export const breakOutText = (t: BreakTrade, sym: string, f: (v: number) => string): string => `${NAME} · ${t.dir === 1 ? 'long' : 'short'} closed (trailing stop) · ${sym} ${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(2)}R · price ${f(t.exit!)}`;
export const MISS_WORDS: Record<Miss, string> = { body: 'body too small', volume: 'too little volume', climax: 'candle too big', narrow: 'range too narrow', grade: 'grade too low', trend: 'against the trend', regime: 'volatility filter' };

export function mountSmartBreakout(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<BreakUi>({
    app, id: ID, name: NAME, icon: '💥', defaults: BREAK_UI, groups: BREAK_GROUPS, perf: true,
    tip: 'graded breakouts out of tight ranges, with a trailing stop.',
    note: 'Squeeze: the range of the last bars, measured in ATR, is among the tightest 30 % of the last 100 bars and not wider than the limit. Those bars form the box. Breakout: a close beyond the box with a big enough body and enough volume; the entry is that close. Caption: bars from the start of the squeeze to the breakout, and the height of the box in ATR. Made for 4h; its author reports that lower timeframes lose the edge. With the three-part grading, min bars 5, min range, expiry and max candle 0, all grades and both filters off it is the first published version, and gives the same breakouts as the published NEAR chart. The weights of the five-part grading and the volatility lines (ATR above 80 % or below 20 % of the last 100 bars) are our own. Delta comes from this feed\'s trades; for loaded history it is an estimate. A few big winners carry the record: in our test on 4h BTC, ETH and SOL about one trade in four won. Without enough daily candles for the trend filter nothing is traded. No spread or commission in the record. Closed bars only; not advice.',
  });
  const volume = chartVolume(app), higher = higherCandles(app, 3000), run = toolCache<BreakResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = pick<BreakParams>(S, BREAK_DEFAULTS), tf = app.cfg.timeframeMs || 60_000, sym = app.feed?.symbol ?? '';
    if (p.trend && p.trendTf < tf) return { note: 'the trend timeframe is below the chart\'s' };
    const vb = volume(S.src, S.custom);
    if (!vb || vb.bars.length < 3) return { note: vb?.note };
    const old = p.trend ? higher(p.trendTf, vb.bars[vb.bars.length - 1].start + tf) : [];
    if (old === '…') return { note: 'loading trend candles…' };
    const h = old === 'n/a' ? [] : old;
    const got = run(`${JSON.stringify(p)}|${h.length}@${h[h.length - 1]?.t}|${vb.key}`, () => vb.bars.map(toBar), (b) => runSmartBreakout(b, p, vb.bars.map((x) => x.delta), h), (r, b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const k = r.breakouts[r.breakouts.length - 1], t = r.trades.find((x) => x.brk === k), out = r.trades.slice(-2).find((x) => x.exitI === li);
      if (S.aOut && out) say('info', breakOutText(out, sym, fmtP));
      if (S.aBreak && k?.i === li) say('signal', breakText(k, t, b[li].c, sym, fmtP) + (t ? dirSuffix(dirOf(ID), { ...t, target: undefined }) : ''));
      if (S.aSqueeze && r.squeeze?.bars === p.minBars) say('info', `${NAME} · squeeze · ${sym} · ${p.minBars} bars between ${fmtP(r.squeeze.lo)} and ${fmtP(r.squeeze.hi)}`);
    });
    return { note: vb.note || (p.trend && h.length < p.trendLen + p.slope ? `the trend filter needs ${p.trendLen + p.slope} closed candles, this feed has ${h.length}` : ''), p, tf, ...got };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d) || !S.boxes) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars);
      for (const k of d.res.breakouts.slice(-S.past)) zone(g, tr, w.X(k.zone.from) - w.bw / 2, w.X(k.i + 1) + w.bw / 2, k.zone.hi, k.zone.lo, k.dir === 1 ? S.cBull : S.cBear, 0.16, 0.5);
    });
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    if (d.note) drawNotice(g, tr, ID, `${NAME}: ${d.note}`);
    if (!('bars' in d)) return;
    const { bars, res } = d, li = bars.length - 1, flipped = dirFlipped(ID);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars), L = (i: number) => w.X(i) - w.bw / 2, R = (i: number) => w.X(i) + w.bw / 2;
      const z = res.squeeze ?? res.zone;
      if (S.boxes && z) {
        // Still open: a dashed frame, faint until it has enough bars.
        const c = res.zone ? S.cAccent : '#8a8f9c', x0 = L(z.from), y0 = tr.pToY(z.hi), wide = R(li) - x0;
        g.strokeStyle = c;
        g.lineWidth = 1;
        g.setLineDash([5, 4]);
        g.strokeRect(x0, y0, wide, tr.pToY(z.lo) - y0);
        g.setLineDash([]);
        note(g, res.squeeze ? `squeeze ${res.squeeze.bars}b` : 'waits for a breakout', x0 + 2, y0 - 8, c, 'left');
      }
      for (const k of res.breakouts.slice(-S.past)) {
        if (R(k.i + 1) < 0 || L(k.zone.from) > tr.plotRight) continue;
        const c = k.dir === 1 ? S.cBull : S.cBear, edge = k.dir === 1 ? k.zone.hi : k.zone.lo;
        if (S.candles) paintBar(g, tr, bars[k.i], c);
        if (S.boxes) {
          hLine(g, tr, L(k.zone.from), R(k.i + 1), edge, c, 2);
          note(g, breakCaption(k), (L(k.zone.from) + R(k.i)) / 2, tr.pToY(edge) - k.dir * 9, '#c5c9d3', 'center');
        }
        tag(g, w.X(k.i), tr.pToY(k.dir === 1 ? bars[k.i].l : bars[k.i].h) + k.dir * 14, `${k.dir === 1 ? '▲' : '▼'}${S.grades ? ` ${k.grade}` : ''}`, c);
        if (S.entry) {
          const y = tr.pToY(bars[k.i].c), text = fmtP(bars[k.i].c);
          hLine(g, tr, w.X(k.i) - 26, w.X(k.i), bars[k.i].c, S.cAccent, 1.5);
          tag(g, w.X(k.i) - 26 - text.length * 3.2, y, text, S.cAccent);
        }
      }
      if (S.marks && !flipped)
        for (const t of res.trades.slice(-S.past)) {
          const e = t.exitI ?? li, c = t.dir === 1 ? S.cBull : S.cBear;
          if (e < w.i0 || t.i > w.i1) continue;
          hLine(g, tr, w.X(t.i), w.X(e), t.stop, S.cBear, 1, [6, 4]);
          g.strokeStyle = c;
          g.lineWidth = 1.5;
          g.beginPath();
          // trail[n] is set at the close of bar i + n and holds during the next one.
          t.trail.forEach((v, n) => {
            const y = tr.pToY(v), x0 = R(t.i + n), x1 = Math.min(x0 + w.bw, w.X(e));
            if (!n) g.moveTo(w.X(t.i), y);
            g.lineTo(x0, y);
            if (x1 > x0) g.lineTo(x1, y);
          });
          g.stroke();
          if (t.exitI !== undefined) {
            cross(g, w.X(e), tr.pToY(t.exit!), t.win ? '#26a69a' : S.cBear);
            note(g, `${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(1)}R`, w.X(e) + 7, tr.pToY(t.exit!), t.win ? '#26a69a' : S.cBear, 'left');
          }
        }
    });
    if (S.table) {
      const k = res.breakouts[res.breakouts.length - 1], miss = res.missed[res.missed.length - 1], sq = res.squeeze, fresh = k?.i === li;
      drawTable(g, tr, ID, 'SMART BREAKOUT', [
        ['Status', fresh ? `BREAKOUT ${k.grade}` : sq?.valid ? 'SQUEEZE' : res.zone ? 'Waits for a breakout' : '–', fresh ? (k.dir === 1 ? S.cBull : S.cBear) : S.cAccent],
        ['Last breakout', k ? `${k.dir === 1 ? 'Up' : 'Down'} ${k.grade} (${li - k.i}b ago)` : '–', k ? (k.dir === 1 ? S.cBull : S.cBear) : '#ffffff'],
        ['Volatility', res.regime ?? '–', res.regime === 'HIGH' ? S.cBear : '#ffffff'],
        ['Squeeze', sq ? `${sq.bars} bars` : '–'],
        ...(d.p.trend ? [['Trend', res.trend === undefined ? 'too few candles' : res.trend ? (res.trend === 1 ? 'Up' : 'Down') : 'Flat', res.trend === 1 ? S.cBull : res.trend === -1 ? S.cBear : '#ffffff']] as const : []),
        ...(miss && li - miss.i < 10 && miss.i > (k?.i ?? -1) ? [['Not taken', `${MISS_WORDS[miss.why]} (${li - miss.i}b ago)`, '#8a8f9c']] as const : []),
      ]);
    }
    if (d.p.exit === 'trail') tradePanel(g, tr, app, ID, 'SMART BREAKOUT', res, bars, res.trades, () => S.enabled);
  };
}
