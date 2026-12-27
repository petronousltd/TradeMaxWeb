/**
 * Squeeze Gate Breakout on the chart — Indicators & Strategies → Flow & Reversal → Reversal & momentum. Draws
 * src/indicators/squeezeGate.ts: the trend cloud, the coil or pause box while it arms, the colour of the break, the
 * entry, stop and three targets, and a dashboard.
 *
 * Usage (main.ts): mountSqueezeGate({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { runSqueezeGate, SGB_DEFAULTS, type SgbGate, type SgbParams, type SgbResult, type SgbTrade } from '../indicators/squeezeGate';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, closedBars, cross, drawNotice, drawTable, hLine, HTF_OPTIONS, inPlot, note, paintBar, pick, tag, toolCache, type ToolGroups, tradePanel, viewOf, zone } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { higherCandles } from './sourceCandles';

const ID = 'squeeze-gate', NAME = 'Squeeze Gate Breakout';
export type SgbUi = SgbParams & { enabled: boolean; htfTf: number; past: number } & Record<'cloud' | 'boxes' | 'levels' | 'flash' | 'cancels' | 'table' | 'aSignal' | 'aArm', boolean> & Record<'cBull' | 'cBear' | 'cArm' | 'cOff', string>;
export const SGB_UI: SgbUi = {
  ...SGB_DEFAULTS, enabled: false, htfTf: 14_400_000, past: 8, cloud: true, boxes: true, levels: true, flash: true, cancels: true, table: true, aSignal: true, aArm: false,
  cBull: '#2ee6c8', cBear: '#ff4d7d', cArm: '#9a8cff', cOff: '#808692',
};
export const SGB_GROUPS: ToolGroups<SgbUi> = [
  ['Squeeze', [{ k: 'useSqueeze', label: 'Squeeze gates on', type: 'check' }, { k: 'volMode', label: 'Volatility measure', options: [['atr', 'ATR rank'], ['bb', 'Bollinger bandwidth rank']] }, { k: 'rankMax', label: 'Squeeze when rank ≤ (%)', num: [1, 100, 'any'] }, { k: 'rankLen', label: 'Rank lookback', num: [20, 500, 1] }, { k: 'atrLen', label: 'ATR length', num: [1, 100, 1] }, { k: 'bbLen', label: 'Bollinger length', num: [2, 100, 1] }]],
  ['Coil', [{ k: 'coilMin', label: 'Min coil bars', num: [2, 100, 1] }, { k: 'coilMax', label: 'Max bars while forming', num: [5, 300, 1] }, { k: 'graceMax', label: 'Grace bars outside squeeze', num: [0, 20, 1] }, { k: 'coilAtr', label: 'Max coil height (× ATR)', num: [0.2, 20, 'any'] }, { k: 'priorLen', label: 'Prior move lookback', num: [5, 100, 1] }, { k: 'contrMin', label: 'Min contraction (%)', num: [0, 95, 'any'] }, { k: 'coilExpiry', label: 'Armed coil expires (bars)', num: [1, 500, 1] }]],
  ['Trend pullbacks', [{ k: 'useTrend', label: 'Trend gates on', type: 'check' }, { k: 'freq', label: 'Signal frequency', options: [['normal', 'Normal'], ['more', 'More'], ['max', 'Max'], ['custom', 'Custom']] }, { k: 'cPause', label: 'Custom: pause bars', num: [1, 20, 1] }, { k: 'cPivot', label: 'Custom: swing lookback', num: [2, 50, 1] }, { k: 'cEr', label: 'Custom: min efficiency', num: [0, 1, 'any'] }, { k: 'erLen', label: 'Efficiency length', num: [2, 100, 1] }, { k: 'slopeLen', label: 'MA1 slope lookback', num: [1, 50, 1] }, { k: 'trendAtr', label: 'Max pause height (× ATR)', num: [0.2, 20, 'any'] }, { k: 'trendExpiry', label: 'Trend gate expires (bars)', num: [1, 100, 1] }]],
  ['Breakout', [{ k: 'breakMode', label: 'Break confirmed by', options: [['close', 'Close beyond the edge'], ['wick', 'Any trade beyond (entry at the edge)']] }, { k: 'side', label: 'Direction', options: [['both', 'Both'], ['long', 'Long only'], ['short', 'Short only']] }, { k: 'useBody', label: 'Require candle body', type: 'check' }, { k: 'bodyMin', label: 'Min body (% of range)', num: [0, 100, 'any'] }, { k: 'useVol', label: 'Require volume', type: 'check' }, { k: 'volLen', label: 'Volume average length', num: [2, 100, 1] }, { k: 'volMult', label: 'Volume ≥ average ×', num: [0.1, 20, 'any'] }]],
  ['Score', [{ k: 'minScore', label: 'Min score', num: [0, 100, 'any'] }, { k: 'wTight', label: 'Weight: tightness', num: [0, 100, 'any'] }, { k: 'wContr', label: 'Weight: contraction', num: [0, 100, 'any'] }, { k: 'wLen', label: 'Weight: length / trend', num: [0, 100, 'any'] }, { k: 'wVol', label: 'Weight: volume', num: [0, 100, 'any'] }, { k: 'wBody', label: 'Weight: body', num: [0, 100, 'any'] }, { k: 'wCloud', label: 'Weight: cloud agreement', num: [0, 100, 'any'] }]],
  ['Trend cloud', [{ k: 'maType', label: 'MA type', options: [['ema', 'EMA'], ['sma', 'SMA']] }, { k: 'ma1Len', label: 'MA1 length', num: [1, 400, 1] }, { k: 'ma2Len', label: 'MA2 length', num: [1, 500, 1] }, { k: 'useCloud', label: 'Filter: right side of the cloud', type: 'check' }, { k: 'useOrder', label: 'Filter: MA order must agree', type: 'check' }]],
  ['Higher timeframe', [{ k: 'htfMode', label: 'HTF filter', options: [['off', 'Off'], ['cloud', 'Cloud agreement'], ['squeeze', 'Inside HTF squeeze'], ['both', 'Both']] }, { k: 'htfTf', label: 'Higher timeframe', options: HTF_OPTIONS }]],
  ['Levels', [{ k: 'stopMode', label: 'Stop at', options: [['edge', 'Opposite edge'], ['mid', 'Midline']] }, { k: 'stopPad', label: 'Stop padding (ticks)', num: [0, 100, 1] }, { k: 'r1', label: 'TP1 (R)', num: [0.1, 50, 'any'] }, { k: 'r2', label: 'TP2 (R)', num: [0.1, 50, 'any'] }, { k: 'r3', label: 'TP3 (R)', num: [0.1, 50, 'any'] }]],
  ['Alerts', [{ k: 'aSignal', label: 'Breakout signal', type: 'check' }, { k: 'aArm', label: 'Gate armed', type: 'check' }]],
  ['Show', [{ k: 'cloud', label: 'Trend cloud', type: 'check' }, { k: 'boxes', label: 'Gate boxes', type: 'check' }, { k: 'levels', label: 'Entry, stop and targets', type: 'check' }, { k: 'flash', label: 'Highlight the signal candle', type: 'check' }, { k: 'cancels', label: 'Cancelled gates', type: 'check' }, { k: 'table', label: 'Dashboard', type: 'check' }, { k: 'past', label: 'Signals shown', num: [1, 40, 1] }, { k: 'cBull', label: 'Long', type: 'color' }, { k: 'cBear', label: 'Short', type: 'color' }, { k: 'cArm', label: 'Armed', type: 'color' }, { k: 'cOff', label: 'Cancelled', type: 'color' }]],
];

const kindWord = (t: Pick<SgbTrade, 'isTrend'>) => (t.isTrend ? 'trend pullback' : 'squeeze break');
export const sgbEntryText = (t: SgbTrade, sym: string, f: (v: number) => string): string =>
  `${NAME} · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · TP ${f(t.tps[0])} / ${f(t.tps[1])} / ${f(t.tps[2])} · ${kindWord(t)}, score ${t.score.toFixed(0)}`;
export const sgbArmText = (gate: SgbGate, sym: string, f: (v: number) => string): string =>
  `${NAME} · gate armed · ${sym} · ${gate.isTrend ? 'trend pullback' : 'squeeze coil'} between ${f(gate.bot)} and ${f(gate.top)}`;
const meter = (p: number): string => {
  const n = Math.round(Math.max(0, Math.min(1, p)) * 6);
  return '■'.repeat(n) + '□'.repeat(6 - n);
};

export function mountSqueezeGate(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<SgbUi>({
    app, id: ID, name: NAME, icon: '🔒', defaults: SGB_UI, groups: SGB_GROUPS, perf: true,
    tip: 'boxes low-volatility coils and trend pauses, then signals the break of the frozen box.',
    note: 'A squeeze coil is a run of bars whose volatility rank sits in the lowest 30 %: its high and low form the box, which arms once the coil is tight and has contracted enough. A trend pause is a swing the trend has not yet exceeded, boxed and armed at once. The gate signals when a candle breaks its frozen edge and passes the chosen filters and a weighted score; the entry is that close (or the edge on a wick break), the stop is the opposite edge, and three targets sit at 1R, 2R and 3R. A gate that does not break in time, or breaks the wrong way, is cancelled (grey). The record counts how often the first target is reached before the stop; it uses only TP1, so it is not the whole picture. Own build of the open "Squeeze Gate Breakout" script, same rules and defaults. No spread or commission in the record. Closed bars only; not advice.',
  });
  const higher = higherCandles(app, 3000), run = toolCache<SgbResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app), tf = app.cfg.timeframeMs || 60_000;
    if (!cb) return undefined;
    const p = pick<SgbParams>(S, SGB_DEFAULTS), sym = app.feed?.symbol ?? '', c = cb.bars();
    if (p.htfMode !== 'off' && S.htfTf <= tf) return { note: 'the higher timeframe must be above the chart\'s' };
    const old = p.htfMode !== 'off' && c.length ? higher(S.htfTf, c[c.length - 1].t + tf) : [];
    if (old === '…') return { note: 'loading higher-timeframe candles…' };
    const h = old === 'n/a' ? [] : old, tick = 0;
    const got = run(`${JSON.stringify(p)}|${S.htfTf}|${h.length}@${h[h.length - 1]?.t}|${tick}|${cb.key}`, () => c, (b) => runSqueezeGate(b, p, tick, h), (r, _b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const t = r.trades[r.trades.length - 1], armed = r.gates.filter((x) => x.state === 'armed' || x.state === 'signal').find((x) => x.armI === li);
      if (S.aSignal && t?.i === li) say('signal', sgbEntryText(t, sym, fmtP) + dirSuffix(dirOf(ID), { ...t, target: t.tps[0] }));
      if (S.aArm && armed) say('info', sgbArmText(armed, sym, fmtP));
    });
    return { note: p.htfMode !== 'off' && h.length < p.ma2Len ? `the higher-timeframe cloud needs ${p.ma2Len} candles, this feed has ${h.length}` : '', p, tf, ...got };
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d)) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars), L = (i: number) => w.X(i) - w.bw / 2, R = (i: number) => w.X(i) + w.bw / 2;
      // Trend cloud fill.
      if (S.cloud) {
        g.save();
        g.beginPath();
        for (let i = w.i0; i <= w.i1; i++) if (Number.isFinite(d.res.ma1[i])) g.lineTo(w.X(i), tr.pToY(d.res.ma1[i]));
        for (let i = w.i1; i >= w.i0; i--) if (Number.isFinite(d.res.ma2[i])) g.lineTo(w.X(i), tr.pToY(d.res.ma2[i]));
        g.closePath();
        const up = (d.res.ma1[w.i1] ?? 0) >= (d.res.ma2[w.i1] ?? 0);
        g.fillStyle = (up ? S.cBull : S.cBear) + '22';
        g.fill();
        g.restore();
      }
      // Gate boxes.
      if (S.boxes)
        for (const gate of d.res.gates.slice(-S.past * 3)) {
          if (!S.cancels && gate.state === 'cancelled') continue;
          const end = gate.endI ?? d.bars.length - 1;
          if (R(end) < 0 || L(gate.startI) > tr.plotRight) continue;
          const col = gate.state === 'cancelled' ? S.cOff : gate.state === 'signal' ? (gate.dir === 1 ? S.cBull : S.cBear) : S.cArm;
          zone(g, tr, L(gate.startI), R(end), gate.top, gate.bot, col, gate.state === 'cancelled' ? 0.05 : 0.14, 0.6);
        }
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
      const w = viewOf(app, tr, bars);
      // Cancelled × marks.
      if (S.boxes && S.cancels)
        for (const gate of res.gates.slice(-S.past * 3))
          if (gate.state === 'cancelled' && gate.endI !== undefined && w.inView(gate.endI))
            note(g, '×', w.X(gate.endI), tr.pToY((gate.top + gate.bot) / 2), S.cOff, 'center');
      // Signals: tag, flash, levels.
      const signals = res.trades.slice(-S.past);
      for (const t of signals) {
        if (!w.inView(t.i)) continue;
        const c = t.dir === 1 ? S.cBull : S.cBear;
        if (S.flash) paintBar(g, tr, bars[t.i], c);
        tag(g, w.X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, `${t.dir === 1 ? '▲' : '▼'}${t.isTrend ? 'T' : ''} ${t.score.toFixed(0)}`, c);
        if (S.levels && !flipped) {
          const end = w.X(t.i) + 12 * w.bw;
          const rows: Array<[number, string, string]> = [[t.entry, 'ENTRY', '#9aa3b5'], [t.stop, 'STOP', S.cBear], [t.tps[0], 'TP1', c], [t.tps[1], 'TP2', c], [t.tps[2], 'TP3', c]];
          for (const [price, name, col] of rows) {
            hLine(g, tr, w.X(t.i), end, price, col, name === 'ENTRY' || name === 'STOP' ? 1.4 : 1, name.startsWith('TP') ? [5, 4] : []);
            note(g, `${name} ${fmtP(price)}`, end + 3, tr.pToY(price), col, 'left');
          }
          if (t.exitI !== undefined && w.inView(t.exitI)) {
            cross(g, w.X(t.exitI), tr.pToY(t.win ? t.target : t.stop), t.win ? S.cBull : S.cBear);
            note(g, `${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(1)}R`, w.X(t.exitI) + 7, tr.pToY(t.win ? t.target : t.stop), t.win ? S.cBull : S.cBear, 'left');
          }
        }
      }
    });
    if (S.table) {
      const live = res.live, last = res.trades[res.trades.length - 1], closed = res.wins + res.losses;
      const aboveCloud = bars[li].c > Math.max(res.ma1[li], res.ma2[li]), belowCloud = bars[li].c < Math.min(res.ma1[li], res.ma2[li]);
      const trendTxt = aboveCloud ? '▲ Above cloud' : belowCloud ? '▼ Below cloud' : 'Inside cloud';
      const gateTxt = !live ? 'DORMANT' : live.state === 'forming' ? 'COILING' : live.isTrend ? `ARMED · TREND ${live.dir === 1 ? '▲' : '▼'}` : 'ARMED · SQUEEZE';
      drawTable(g, tr, ID, 'SQUEEZE GATE', [
        ['Gate', gateTxt, live ? S.cArm : S.cOff],
        ['Coil bars', live ? `${meter(live.isTrend ? 1 : live.bars / d.p.coilMin)} ${live.bars}` : '–', S.cArm],
        ['Contraction', live ? `${meter(d.p.contrMin > 0 ? (live.contr * 100) / d.p.contrMin : 1)} ${(live.contr * 100).toFixed(0)}% / ${d.p.contrMin.toFixed(0)}%` : '–', S.cArm],
        ['Squeeze rank', `${(res.rank[li] ?? NaN).toFixed(0)} / ≤${d.p.rankMax.toFixed(0)}`, (res.rank[li] ?? 100) <= d.p.rankMax ? S.cBull : '#ffffff'],
        ['Trend', `${trendTxt} · ER ${(res.er[li] ?? 0).toFixed(2)}`, aboveCloud ? S.cBull : belowCloud ? S.cBear : S.cOff],
        ['HTF', d.p.htfMode === 'off' ? 'Off' : `${res.htfDir === 1 ? '▲' : res.htfDir === -1 ? '▼' : '–'} rank ${(res.htfRank ?? NaN).toFixed(0)}`, d.p.htfMode === 'off' ? S.cOff : res.htfDir === 1 ? S.cBull : res.htfDir === -1 ? S.cBear : '#ffffff'],
        ['Last gate', last ? `${last.dir === 1 ? '▲ LONG' : '▼ SHORT'}${last.isTrend ? ' (trend)' : ''} ${last.score.toFixed(0)} · ${li - last.i}b ago` : '–', last ? (last.dir === 1 ? S.cBull : S.cBear) : S.cOff],
        ['TP1 before stop', closed === 0 ? '–' : `${((100 * res.wins) / closed).toFixed(0)}% of ${closed}`, '#ffffff'],
      ]);
    }
    tradePanel(g, tr, app, ID, 'SQUEEZE GATE', res, bars, res.trades, () => S.enabled);
  };
}
