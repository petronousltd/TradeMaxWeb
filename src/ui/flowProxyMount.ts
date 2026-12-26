/**
 * Flow Proxy Map on the chart — Indicators & Strategies → Flow & Reversal → Order-flow & auction models. Draws
 * src/indicators/flowProxy.ts: heat bands of traded volume, shelves, absorption bubbles, the day's volume profile, a
 * flow table of the newest bars, and trades with their record.
 *
 * Usage (main.ts): mountFlowProxy({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { checkCount, checkWords, FLOW_PROXY_DEFAULTS, type FlowProxyParams, type FlowProxyResult, type FlowTrade, HEAT_WORDS, runFlowProxy } from '../indicators/flowProxy';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, drawNotice, hLine, inPlot, note, pick, toBar, toolCache, type ToolGroups, tradeMarks, tradeOutText, tradePanel, tradeText, viewOf } from './chartTool';
import { shortVol } from './heavyAbsorptionMount';
import { panelPos } from './panelDrag';
import { dirOf } from './perfPanel';
import { dayKindFor, flatVolume, insideCandles, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'flow-proxy', NAME = 'Flow Proxy Map';
export type FlowProxyUi = FlowProxyParams & { enabled: boolean; src: VolumeSource; custom: string; from: number } & Record<'heat' | 'shelves' | 'bubbles' | 'profile' | 'table' | 'marks' | 'aIn' | 'aOut' | 'aAbs', boolean> & Record<'cUp' | 'cDown', string>;
export const FLOW_PROXY_UI: FlowProxyUi = { ...FLOW_PROXY_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', from: 2, heat: true, shelves: true, bubbles: true, profile: true, table: true, marks: true, aIn: true, aOut: true, aAbs: false, cUp: '#2fbf8f', cDown: '#f0616d' };
export const FLOW_PROXY_GROUPS: ToolGroups<FlowProxyUi> = [
  ['Heat and shelves', [{ k: 'window', label: 'Bars remembered', num: [12, 500, 1] }, { k: 'row', label: 'Row height (× ATR)', num: [0.05, 5, 'any'] }, { k: 'shelf', label: 'Shelf, min share of the busiest row', num: [0.3, 1, 'any'] }]],
  ['Absorption', [{ k: 'heavy', label: 'Volume × average', num: [1, 20, 'any'] }, { k: 'body', label: 'Max body, share of the bar', num: [0.05, 1, 'any'] }]],
  ['Trades', [{ k: 'need', label: 'Checks needed (of 5)', num: [2, 5, 1] }, { k: 'swing', label: 'Swing strength', num: [2, 50, 1] }, { k: 'pad', label: 'Stop beyond 3 bars (× ATR)', num: [0, 10, 'any'] }, { k: 'minRr', label: 'Min target (R)', num: [0.5, 20, 'any'] }, { k: 'maxRr', label: 'Max target (R)', num: [0.5, 50, 'any'] }, { k: 'regular', label: 'Only weekdays in these hours', type: 'check' }, { k: 'hours', label: 'New York time', type: 'session' }]],
  ['Volume data', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Alerts', [{ k: 'aIn', label: 'Entry', type: 'check' }, { k: 'aOut', label: 'Exit', type: 'check' }, { k: 'aAbs', label: 'Absorption', type: 'check' }]],
  ['Show', [{ k: 'heat', label: 'Heat', type: 'check' }, { k: 'from', label: 'Heat from', options: [1, 2, 3, 4, 5].map((v) => [v, HEAT_WORDS[v]] as const) }, { k: 'shelves', label: 'Shelves', type: 'check' }, { k: 'bubbles', label: 'Absorption', type: 'check' }, { k: 'profile', label: 'Day profile', type: 'check' }, { k: 'marks', label: 'Trades', type: 'check' }, { k: 'table', label: 'Flow table', type: 'check' }, { k: 'cUp', label: 'Buying', type: 'color' }, { k: 'cDown', label: 'Selling', type: 'color' }]],
];
/** Colours of the heat levels 0–5. */
const HEAT = ['#10141c', '#0060a8', '#1ab7ea', '#f2f6fa', '#ffd91a', '#f41a00'];
export const flowProxyText = (t: FlowTrade, sym: string, f: (v: number) => string): string => tradeText(NAME, t, sym, f, `${checkCount(t.checks)} of 5 checks: ${checkWords(t.checks)}`);
export const flowAbsorbText = (dir: 1 | -1, rel: number, sym: string, price: string): string => `${NAME} · ${dir === 1 ? 'selling' : 'buying'} absorbed · ${sym} · ${rel.toFixed(1)}x volume · close ${price}`;

/** The newest six bars: net flow, total, buying and selling, with the heat scale on top. */
function drawFlowTable(g: CanvasRenderingContext2D, tr: ChartTransform, r: FlowProxyResult, li: number, cUp: string, cDown: string): void {
  const cw = 46, first = 72, w = first + 6 * cw + 8, h = 104;
  const { x, y } = panelPos(`${ID}:flow`, 8, tr.priceBottom - h - 8, w, h);
  g.save();
  g.fillStyle = 'rgba(0,0,0,0.82)';
  g.fillRect(x, y, w, h);
  g.font = '600 10px system-ui, sans-serif';
  g.textBaseline = 'middle';
  const cell = (row: number, k: number, text: string, col = '#ffffff') => {
    g.textAlign = k < 0 ? 'left' : 'center';
    g.fillStyle = col;
    g.fillText(text, k < 0 ? x + 8 : x + first + (k + 0.5) * cw, y + 10 + row * 15);
  };
  cell(0, -1, 'Heat', '#b8bcc8');
  for (let k = 0; k < 6; k++) {
    cell(0, k, HEAT_WORDS[k], '#b8bcc8');
    g.fillStyle = HEAT[k];
    g.fillRect(x + first + k * cw + 1, y + 18, cw - 2, 7);
  }
  ['Bars ago', 'Net flow', 'Total', 'Buying', 'Selling'].forEach((t, q) => cell(q + 1.6, -1, t, '#b8bcc8'));
  for (let k = 0; k < 6; k++) {
    const i = li - 5 + k;
    if (i < r.start) continue;
    const net = r.buy[i] - r.sell[i];
    cell(1.6, k, k === 5 ? 'now' : String(5 - k), '#b8bcc8');
    cell(2.6, k, `${net > 0 ? '+' : net < 0 ? '−' : ''}${net ? shortVol(Math.abs(net)) : '0'}`, net >= 0 ? cUp : cDown);
    cell(3.6, k, shortVol(r.buy[i] + r.sell[i]));
    cell(4.6, k, shortVol(r.buy[i]), cUp);
    cell(5.6, k, shortVol(r.sell[i]), cDown);
  }
  g.restore();
}

export function mountFlowProxy(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<FlowProxyUi>({
    app, id: ID, name: NAME, icon: '🌡️', defaults: FLOW_PROXY_UI, groups: FLOW_PROXY_GROUPS, perf: true,
    tip: 'an estimate of buying, selling and absorption from candles, drawn as a heat map with shelves and trades.',
    note: 'An estimate, not order flow: small candles that close up count as buying, those that close down as selling. It cannot see the order book, resting orders or who traded; for real prints use the footprint tools. Heat = where volume traded over the last bars of the day. A shelf is its peak. A bubble = heavy volume that went nowhere. A trade needs price to sweep a swing or return to a shelf, and enough of the five checks: swing swept, at a shelf, flow turned, absorption, close rejects. The target is the nearest swing or shelf that pays enough for the risk. The rules and numbers were chosen for this app and are not a tested edge. No spread or commission. Closed bars only; not advice.',
  });
  let wait = '';
  const inside = insideCandles(app, 20_000, (t) => (wait = t));
  const run = toolCache<FlowProxyResult>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const tf = app.cfg.timeframeMs || 60_000;
    if (tf > 900_000) return drawNotice(g, tr, ID, `${NAME}: use a chart of 15m or lower`);
    const m = inside(S.src, S.custom, 60_000, false, true);
    if (!m) return void (wait && drawNotice(g, tr, ID, `${NAME}: ${wait}`));
    if (!m.other && flatVolume(app.fp?.bars ?? [])) return drawNotice(g, tr, ID, `${NAME}: this feed has no volume, pick a volume source in the settings`);
    if (m.note) drawNotice(g, tr, ID, `${NAME}: ${m.note}`);
    const p = pick<FlowProxyParams>(S, FLOW_PROXY_DEFAULTS), sym = app.feed?.symbol ?? '', day = dayKindFor(app.feed?.feedKind ?? '', sym);
    const { bars, res } = run(`${JSON.stringify(p)}|${day}|${m.key}`, () => m.bars.map(toBar), (b) => runFlowProxy(b, m.sub.map(toBar), p, tf, day, !!m.other), (r, b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const t = r.trades[r.trades.length - 1], q = r.absorption[r.absorption.length - 1];
      if (S.aOut && t?.exitI === li) say('info', tradeOutText(NAME, t, sym, fmtP(b[li].c)));
      if (S.aIn && t?.i === li) say('signal', flowProxyText(t, sym, fmtP) + dirSuffix(dirOf(ID), t));
      if (S.aAbs && q?.i === li) say('info', flowAbsorbText(q.dir, q.rel, sym, fmtP(b[li].c)));
    });
    const li = bars.length - 1, w = viewOf(app, tr, bars);
    inPlot(g, tr, () => {
      if (S.heat)
        for (const q of res.heat) {
          if (q.level < S.from || q.to < w.i0 || q.from > w.i1) continue;
          const y = tr.pToY(q.hi);
          g.fillStyle = alpha(HEAT[q.level], 0.2 + q.level * 0.05);
          g.fillRect(w.X(q.from) - w.bw / 2, y, (q.to - q.from + 1) * w.bw, tr.pToY(q.lo) - y);
        }
      const d = res.profile;
      if (S.profile && d) {
        const max = Math.max(...d.buy.map((v, r) => v + d.sell[r])), wide = tr.plotRight * 0.16;
        if (max > 0)
          d.buy.forEach((v, r) => {
            const y = tr.pToY(d.lo + d.step * (r + 1)), hgt = Math.max(1, tr.pToY(d.lo + d.step * r) - y - 1);
            const a = (v / max) * wide, z = (d.sell[r] / max) * wide;
            g.fillStyle = 'rgba(214,222,236,0.34)';
            g.fillRect(tr.plotRight - a, y, a, hgt);
            g.fillStyle = 'rgba(140,150,168,0.3)';
            g.fillRect(tr.plotRight - a - z, y, z, hgt);
          });
      }
      if (S.shelves)
        for (const s of res.shelves) {
          hLine(g, tr, w.X(Math.max(0, li - 20)), tr.plotRight, s.p, '#ffd91a', 1, [6, 4]);
          note(g, `shelf ${fmtP(s.p)}`, tr.plotRight - 6, tr.pToY(s.p), '#ffd91a');
        }
      if (S.bubbles)
        for (const q of res.absorption) {
          if (!w.inView(q.i)) continue;
          const c = q.dir === 1 ? S.cUp : S.cDown, x = bars[q.i];
          g.fillStyle = alpha(c, 0.45);
          g.strokeStyle = c;
          g.lineWidth = 1;
          g.beginPath();
          g.arc(w.X(q.i), tr.pToY(q.dir === 1 ? x.l : x.h) + q.dir * 7, Math.min(10, 3 + q.rel), 0, Math.PI * 2);
          g.fill();
          g.stroke();
        }
      if (S.marks) tradeMarks(g, tr, w, ID, res.trades, bars, S.cUp, S.cDown);
    });
    if (S.table) drawFlowTable(g, tr, res, li, S.cUp, S.cDown);
    tradePanel(g, tr, app, ID, 'FLOW PROXY MAP', res, bars, res.trades, () => S.enabled, [['CHECKS NEEDED', `${S.need} of 5`]]);
  };
}
