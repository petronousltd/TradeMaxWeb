/**
 * Heavy Absorption on the chart — Indicators & Strategies → Flow & Reversal. Draws src/indicators/heavyAbsorption.ts (the
 * user's Pine script): circles where unusually large one-sided volume traded inside a bar. The slices are candles of the
 * volume source: 1 minute everywhere, seconds where the exchange publishes them. Marks only, no trades.
 *
 * Usage (main.ts): mountHeavyAbsorption({ app, chart });
 */
import type { OrderflowApp } from '../app';
import type { FootprintBar } from '../core/types';
import { HA_DEFAULTS, type HaBar, type HaMark, type HaParams, runHeavyAbsorption } from '../indicators/heavyAbsorption';
import type { ChartView } from './chart';
import { alpha, chartTool, drawNotice, inPlot, liveBarGate, type ToolGroups } from './chartTool';
import { insideCandles, marketKey, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'heavy-absorption';
export type HaUi = HaParams & { enabled: boolean; slice: number; src: VolumeSource; custom: string; showVol: boolean; alerts: boolean; buy: string; sell: string };
export const HA_UI: HaUi = { ...HA_DEFAULTS, enabled: false, slice: 60_000, src: 'auto', custom: 'binance:XAUUSDT', showVol: true, alerts: true, buy: '#2fbf8f', sell: '#f0616d' };
export const HA_GROUPS: ToolGroups<HaUi> = [
  ['Heavy volume', [{ k: 'lookback', label: 'Lookback bars', num: [10, 2000, 1] }, { k: 'devs', label: 'Deviations', num: [0, 20, 0.1] }, { k: 'minVol', label: 'Minimum volume', num: [0, 1e12, 'any'] }]],
  ['Data', [{ k: 'slice', label: 'Slice size', options: [[60_000, '1 minute'], [15_000, '15 seconds'], [5_000, '5 seconds'], [1_000, '1 second']] }, { k: 'src', label: 'Volume source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom source', type: 'market' }]],
  ['Show', [{ k: 'showVol', label: 'Volume', type: 'check' }, { k: 'buy', label: 'Buy', type: 'color' }, { k: 'sell', label: 'Sell', type: 'color' }, { k: 'alerts', label: 'Alerts', type: 'check' }]],
];
export const shortVol = (v: number): string => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e4 ? `${(v / 1e3).toFixed(1)}K` : v >= 10 ? v.toFixed(0) : Number(v.toPrecision(2)).toString());

export function mountHeavyAbsorption(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<HaUi>({
    app, id: ID, name: 'Heavy Absorption', icon: '🧲', defaults: HA_UI, groups: HA_GROUPS,
    tip: 'circles where unusually large one-sided volume traded inside a bar.',
    note: 'Each bar is cut into slices; slices far above the usual volume are added up per side, and the circle sits where the largest one closed. It is not a buy or sell signal. Slices of seconds only work where the exchange publishes such candles (OKX, Bitget) and reach back a few hours at most. Spot gold and similar feeds have no volume: Auto then reads Binance\'s perpetual.',
  });
  let note = '';
  const minutes = insideCandles(app, 20_000, (t) => (note = t));
  const seconds = insideCandles(app, 6_000, (t) => (note = t));
  const toBar = (b: FootprintBar): HaBar => ({ t: b.start, o: b.open, c: b.close, v: b.volume });
  const newBar = liveBarGate(app);
  let fmtP = String as (v: number) => string;
  let cache: { key: string; market: string; bars: FootprintBar[]; marks: HaMark[] } | undefined;
  const state = () => {
    const market = marketKey(app);
    const m = (S.slice < 60_000 ? seconds : minutes)(S.src, S.custom, S.slice, false, false);
    if (!m) return cache?.market === market && !note.startsWith('Volume source') ? cache : undefined;
    note = m.note;
    const p: HaParams = { lookback: S.lookback, devs: S.devs, minVol: S.minVol };
    const key = `${JSON.stringify(p)}|${S.slice}|${m.key}`;
    if (cache?.key !== key) {
      cache = { key, market, bars: m.bars, marks: runHeavyAbsorption(m.bars.map(toBar), app.cfg.timeframeMs || 60_000, m.sub.map(toBar), p, !!m.other) };
      const li = m.bars.length - 1;
      if (newBar(market, m.bars[li].start) && S.alerts)
        for (const q of cache.marks.slice(-2)) if (q.i === li) app.pushEvent({ ts: Date.now(), level: 'info', text: `Heavy Absorption · heavy ${q.dir === 1 ? 'buying' : 'selling'} · ${app.feed?.symbol ?? ''} · volume ${shortVol(q.vol)} near ${fmtP(q.price)}` });
    }
    return cache;
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cs = state();
    if (cs)
      inPlot(g, tr, () => {
        g.font = '600 10px system-ui, sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        for (const q of cs.marks) {
          if (q.i < tr.first - 1 || q.i > tr.last + 1) continue;
          const x = tr.tsToX(cs.bars[q.i].start) + (tr.barW ?? 8) / 2, y = tr.pToY(q.price);
          g.fillStyle = alpha(q.dir === 1 ? S.buy : S.sell, 0.55);
          g.beginPath();
          g.arc(x, y, q.size > 0.8 ? 15 : q.size > 0.55 ? 11 : q.size > 0.3 ? 8 : 5, 0, Math.PI * 2);
          g.fill();
          if (!S.showVol) continue;
          g.fillStyle = '#ffffff';
          g.fillText(shortVol(q.vol), x, y + 0.5);
        }
      });
    if (note) drawNotice(g, tr, ID, `Heavy Absorption: ${note}`);
  };
}
