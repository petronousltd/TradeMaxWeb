/**
 * Prime Indicator on the chart — Indicators & Strategies → Flow & Reversal. Draws src/indicators/primeIndicator.ts (the
 * user's Pine script): three EMAs, BUY / SELL and exit marks, the newest trade's levels, and a table with the trend on
 * four timeframes (their own closed candles from the chart's feed).
 *
 * Usage (main.ts): mountPrimeIndicator({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { Bar } from '../indicators/barTools';
import { PRIME_DEFAULTS, type PrimeParams, type PrimeResult, primeTrend, type PrimeTrade, runPrime } from '../indicators/primeIndicator';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { alpha, chartTool, drawNotice, drawTable, HTF_OPTIONS, inPlot, liveBarGate, tag, toBar, type ToolGroups } from './chartTool';
import { dirFlipped, dirOf, dirTrade, drawPerfPanel, perfOf } from './perfPanel';
import { chartVolume, higherCandles, marketKey, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'prime-indicator';
export type PrimeUi = PrimeParams & { enabled: boolean; src: VolumeSource; custom: string; tf1: number; tf2: number; tf3: number; tf4: number; cBuy: string; cSell: string; cExit: string } & Record<'dash' | 'exits' | 'levels' | 'alerts' | 'aExit', boolean>;
export const PRIME_UI: PrimeUi = { ...PRIME_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', dash: true, tf1: 900_000, tf2: 3_600_000, tf3: 14_400_000, tf4: 86_400_000, exits: true, levels: true, alerts: true, aExit: true, cBuy: '#00e676', cSell: '#ff5252', cExit: '#ffc107' };
export const PRIME_GROUPS: ToolGroups<PrimeUi> = [
  ['Trend', [{ k: 'fast', label: 'Fast EMA', num: [1, 1000, 1] }, { k: 'mid', label: 'Mid EMA', num: [1, 1000, 1] }, { k: 'slow', label: 'Slow EMA', num: [1, 1000, 1] }]],
  ['Filters', [{ k: 'rsiLen', label: 'RSI length', num: [1, 200, 1] }, { k: 'buyMin', label: 'BUY RSI from', num: [0, 100, 1] }, { k: 'buyMax', label: 'to', num: [0, 100, 1] }, { k: 'sellMin', label: 'SELL RSI from', num: [0, 100, 1] }, { k: 'sellMax', label: 'to', num: [0, 100, 1] }, { k: 'volLen', label: 'Volume average', num: [1, 500, 1] }, { k: 'volMin', label: 'Min relative volume', num: [0, 50, 0.1] }, { k: 'body', label: 'Min body %', num: [0, 100, 5] }]],
  ['Volume data', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Risk and record (× ATR)', [{ k: 'atrLen', label: 'ATR length', num: [1, 200, 1] }, { k: 'sl', label: 'Stop', num: [0.1, 50, 0.1] }, { k: 'tp1', label: 'TP1', num: [0.1, 100, 0.1] }, { k: 'tp2', label: 'TP2', num: [0.1, 100, 0.1] }, { k: 'tp3', label: 'TP3', num: [0.1, 100, 0.1] }, { k: 'exitAt', label: 'Record closes at', options: [[1, 'TP1'], [2, 'TP2'], [3, 'TP3']] }]],
  ['Trend table', [{ k: 'dash', label: 'Show', type: 'check' }, ...(['tf1', 'tf2', 'tf3', 'tf4'] as const).map((k, i) => ({ k, label: `Timeframe ${i + 1}`, options: HTF_OPTIONS }))]],
  ['Show and alerts', [{ k: 'levels', label: 'Trade levels', type: 'check' }, { k: 'exits', label: 'Exit marks', type: 'check' }, { k: 'cBuy', label: 'Buy', type: 'color' }, { k: 'cSell', label: 'Sell', type: 'color' }, { k: 'cExit', label: 'Exit', type: 'color' }, { k: 'alerts', label: 'Alert on entries', type: 'check' }, { k: 'aExit', label: 'on exits', type: 'check' }]],
];
export const primeAlertText = (t: PrimeTrade, sym: string, f: (v: number) => string): string =>
  `Prime Indicator · ${t.dir === 1 ? 'LONG' : 'SHORT'} ${sym} @ ${f(t.entry)} · SL ${f(t.stop)} · ${t.tps.map((x, k) => `TP${k + 1} ${f(x)}`).join(' · ')}`;
const PARAMS = Object.keys(PRIME_DEFAULTS) as Array<keyof PrimeParams>;

export function mountPrimeIndicator(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<PrimeUi>({
    app, id: ID, name: 'Prime Indicator', icon: '⭐', defaults: PRIME_UI, groups: PRIME_GROUPS, perf: true,
    tip: 'EMA trend pullbacks filtered by RSI, volume and candle body, with a multi-timeframe trend table.',
    note: 'BUY: EMAs stacked up and a green bar that dips to the fast EMA and closes above it, with RSI, volume and body inside the limits; SELL is the mirror. A × marks the script\'s exit: a close beyond the mid EMA or the opposite signal. The record closes at the stop, the chosen target or that exit, with no spread or commission. Without real volume no bar passes the volume filter: pick a source, or set the minimum to 1 to skip it. Closed bars only; nothing is traded, not advice.',
  });
  const volume = chartVolume(app);
  const higher = higherCandles(app, 1000);
  const trends = new Map<string, string>();
  const newBar = liveBarGate(app);
  let fmtP = String as (v: number) => string;
  let cache: { key: string; bars: Bar[]; res: PrimeResult } | undefined;
  const state = (key0: string, make: () => Bar[]) => {
    const key = `${PARAMS.map((k) => S[k]).join()}|${key0}`;
    if (cache?.key !== key) {
      const bars = make();
      const res = runPrime(bars, Object.fromEntries(PARAMS.map((k) => [k, S[k]])) as unknown as PrimeParams);
      cache = { key, bars, res };
      const li = bars.length - 1;
      if (newBar(marketKey(app), bars[li].t)) {
        const sym = app.feed?.symbol ?? '';
        const t = res.trades[res.trades.length - 1];
        const out = res.trades.slice(-2).find((q) => q.out === li);
        if (S.aExit && out) app.pushEvent({ ts: Date.now(), level: 'info', text: `Prime Indicator · exit ${out.dir === 1 ? 'long' : 'short'} · ${sym} at ${fmtP(bars[li].c)}` });
        if (S.alerts && t?.i === li) app.pushEvent({ ts: Date.now(), level: 'signal', text: primeAlertText(t, sym, fmtP) + dirSuffix(dirOf(ID), { ...t, target: t.tps[S.exitAt - 1] }) });
      }
    }
    return cache;
  };
  /** Trend of one timeframe, from its candles closed by the chart's newest closed bar. */
  const trendOf = (tf: number, end: number): string => {
    const bars = higher(tf, end);
    if (typeof bars === 'string') return bars;
    const key = `${app.feed?.feedKind}|${app.feed?.symbol}|${tf}|${S.fast}|${S.mid}|${S.slow}|${bars.length}|${bars[bars.length - 1]?.t}`;
    let v = trends.get(key);
    if (!v) {
      const d = primeTrend(bars.map((b) => b.c), S);
      v = d === undefined ? 'n/a' : d === 1 ? 'BULL' : d === -1 ? 'BEAR' : 'FLAT';
      if (trends.size > 50) trends.clear();
      trends.set(key, v);
    }
    return v;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const vb = volume(S.src, S.custom);
    if (!vb) return;
    if (vb.note && !(S.volMin <= 1 && vb.note.startsWith('This feed'))) drawNotice(g, tr, ID, `Prime Indicator: ${vb.note}`);
    if (!vb.bars.length) return;
    const { bars, res } = state(vb.key, () => vb.bars.map(toBar));
    inPlot(g, tr, () => draw(g, tr, bars, res));
    const li = bars.length - 1;
    if (S.dash) {
      const end = bars[li].t + (app.cfg.timeframeMs || 60_000);
      const col = (v: string) => (v === 'BULL' ? S.cBuy : v === 'BEAR' ? S.cSell : '#9e9e9e');
      drawTable(g, tr, ID, 'PRIME DASHBOARD', [
        ...[S.tf1, S.tf2, S.tf3, S.tf4].map((tf): [string, string, string] => {
          const v = trendOf(tf, end);
          return [String(HTF_OPTIONS.find(([x]) => x === tf)?.[1]), v, col(v)];
        }),
        ['RSI', Number.isFinite(res.rsi[li]) ? res.rsi[li].toFixed(0) : '–'],
        ['Rel. volume', res.relVol[li].toFixed(2)],
      ]);
    }
    drawPerfPanel(g, tr, ID, 'PRIME INDICATOR', perfOf(res, () => res.trades.filter((t) => t.r !== undefined).map((t) => ({ dir: t.dir, r: t.r!, win: t.win }))), {
      dir: { bars: app.fp?.bars, t: bars, trades: () => res.trades.map((t) => dirTrade(t.dir, t.i, t.entry, t.stop, t.tps[S.exitAt - 1], t.exitI, t.timed)) },
      visible: () => S.enabled,
    });
  };
  const draw = (g: CanvasRenderingContext2D, tr: ChartTransform, bars: Bar[], res: PrimeResult) => {
    const bw = tr.barW ?? 8;
    // The bars may start later than the chart's (the volume source reaches less far back): find them by time.
    const off = Math.max(0, (app.fp?.bars ?? []).findIndex((b) => b.start === bars[0].t));
    const i0 = Math.max(0, Math.floor(tr.first) - 1 - off), i1 = Math.min(bars.length - 1, Math.ceil(tr.last) + 1 - off);
    const X = (i: number) => tr.tsToX(bars[i].t) + bw / 2;
    const curve = (v: number[], col: string, w: number) => {
      g.strokeStyle = col;
      g.lineWidth = w;
      g.beginPath();
      let on = false;
      for (let i = i0; i <= i1; i++) {
        if (!Number.isFinite(v[i])) continue;
        if (on) g.lineTo(X(i), tr.pToY(v[i]));
        else g.moveTo(X(i), tr.pToY(v[i]));
        on = true;
      }
      g.stroke();
    };
    curve(res.fast, '#42a5f5', 1);
    curve(res.mid, '#ab47bc', 1);
    curve(res.slow, '#ff9800', 2);
    for (const t of res.trades) {
      const up = t.dir === 1;
      if (t.i >= i0 && t.i <= i1) tag(g, X(t.i), tr.pToY(up ? bars[t.i].l : bars[t.i].h) + t.dir * 14, up ? 'BUY' : 'SELL', up ? S.cBuy : S.cSell);
      if (!S.exits || t.out === undefined || t.out < i0 || t.out > i1) continue;
      const x = X(t.out), y = tr.pToY(up ? bars[t.out].h : bars[t.out].l) - t.dir * 8;
      g.strokeStyle = S.cExit;
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(x - 4, y - 4);
      g.lineTo(x + 4, y + 4);
      g.moveTo(x + 4, y - 4);
      g.lineTo(x - 4, y + 4);
      g.stroke();
    }
    const t = res.trades[res.trades.length - 1];
    if (!t || !S.levels || dirFlipped(ID)) return;
    const col = t.dir === 1 ? S.cBuy : S.cSell;
    const x0 = X(t.i), x1 = x0 + bw * 40;
    const rows: Array<[string, number, string, number[], number]> = [['ENTRY', t.entry, col, [], 2], ['SL', t.stop, S.cExit, [6, 4], 1], ...t.tps.map((p, k): [string, number, string, number[], number] => [`TP${k + 1}`, p, alpha(col, 0.7), [2, 3], 1])];
    g.font = '600 10px system-ui, sans-serif';
    g.textAlign = 'right';
    g.textBaseline = 'bottom';
    for (const [name, p, c, dash, w] of rows) {
      const y = Math.round(tr.pToY(p)) + 0.5;
      g.strokeStyle = g.fillStyle = c;
      g.lineWidth = w;
      g.setLineDash(dash);
      g.beginPath();
      g.moveTo(x0, y);
      g.lineTo(x1, y);
      g.stroke();
      g.fillText(`${name} ${fmtP(p)}`, Math.min(x1, tr.plotRight - 4), y - 2);
    }
    g.setLineDash([]);
  };
}
