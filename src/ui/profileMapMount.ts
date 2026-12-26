/**
 * Profile Map on the chart — Indicators & Strategies → Flow & Reversal → Order-flow & auction models. Draws
 * src/indicators/profileMap.ts: up to five rolling volume maps behind the candles, their POCs, and the Jaws and range
 * trades with their record.
 *
 * Usage (main.ts): mountProfileMap({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { MAP_DEFAULTS, MAP_SLOTS, mainCluster, type MapParams, type MapResult, mapState, type MapState, type MapTrade, type ProfileMap, runProfileMap } from '../indicators/profileMap';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, cross, drawNotice, drawTable, hLine, inPlot, note, pick, tag, toBar, toolCache, type ToolGroups, tradePanel, tradeText, viewOf } from './chartTool';
import { dirFlipped, dirOf } from './perfPanel';
import { chartVolume, VOLUME_SOURCES, type VolumeSource } from './sourceCandles';

const ID = 'profile-map', NAME = 'Profile Map';
/** Newest closed bars used on the chart: the maps reach back 1,000 at most, the rest is the record. */
const BARS = 3000;
export type MapUi = MapParams & { enabled: boolean; src: VolumeSource; custom: string } & Record<'prices' | 'marks' | 'table' | 'aIn' | 'aOut' | 'aValue', boolean> & Record<'cHigh' | 'cMid' | 'cLow' | 'cPoc' | 'cUp' | 'cDown', string>;
export const MAP_UI: MapUi = {
  ...MAP_DEFAULTS, enabled: false, src: 'auto', custom: 'binance:XAUUSDT', prices: true, marks: true, table: true, aIn: true, aOut: true, aValue: false,
  cHigh: '#ff1a1a', cMid: '#8a1a8a', cLow: '#1a1aff', cPoc: '#ffeb3b', cUp: '#26a69a', cDown: '#ef5350',
};
export const MAP_GROUPS: ToolGroups<MapUi> = [
  ...MAP_SLOTS.map((n) => [`Map ${n}`, [
    { k: `on${n}`, label: 'Show', type: 'check' }, { k: `lines${n}`, label: 'Lines', num: [10, 200, 1] },
    { k: `start${n}`, label: 'Bar start (bars back)', num: [0, 1000, 1] }, { k: `stop${n}`, label: 'Bar stop', num: [0, 1000, 1] },
  ]] as ToolGroups<MapUi>[number]),
  ['Value area and POCs', [{ k: 'va', label: 'Value area %', num: [30, 95, 'any'] }, { k: 'peak', label: 'Further POC: min % of the biggest', num: [10, 100, 'any'] }, { k: 'dip', label: 'Dip before it, max % of it', num: [5, 100, 'any'] }, { k: 'deep', label: 'Same, inside the main value area', num: [5, 100, 'any'] }]],
  ['Jaws', [{ k: 'jaws', label: 'Trade it (map 1)', type: 'check' }, { k: 'gap', label: 'Gap, min % of the map', num: [5, 90, 'any'] }, { k: 'thin', label: 'Volume in the gap, max % of the smaller POC', num: [5, 100, 'any'] }, { k: 'stopAt', label: 'Stop beyond', options: [['value', 'the value area'], ['poc', 'the POC']] }, { k: 'target', label: 'Target', options: [['half', 'half the gap'], ['edge', 'just before the other value area']] }, { k: 'trail', label: 'Move the stop just inside the value area once in the gap', type: 'check' }]],
  ['Range', [{ k: 'range', label: 'Trade turns at the value area edges', type: 'check' }, { k: 'rangeTo', label: 'Target', options: [['poc', 'the POC'], ['edge', 'the opposite edge']] }]],
  ['Both', [{ k: 'pad', label: 'Room beyond a level (lines)', num: [0, 20, 'any'] }, { k: 'minRr', label: 'Min reward : risk (0 = off)', num: [0, 20, 'any'] }]],
  ['Volume', [{ k: 'src', label: 'Source', options: VOLUME_SOURCES }, { k: 'custom', label: 'Custom market', type: 'market' }]],
  ['Alerts', [{ k: 'aIn', label: 'Entry', type: 'check' }, { k: 'aOut', label: 'Exit', type: 'check' }, { k: 'aValue', label: 'Close out of the value area', type: 'check' }]],
  ['Show', [{ k: 'prices', label: 'POC prices', type: 'check' }, { k: 'marks', label: 'Trades', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cHigh', label: 'Value area', type: 'color' }, { k: 'cMid', label: 'Outside value', type: 'color' }, { k: 'cLow', label: 'Little volume', type: 'color' }, { k: 'cPoc', label: 'POC', type: 'color' }, { k: 'cUp', label: 'Long', type: 'color' }, { k: 'cDown', label: 'Short', type: 'color' }]],
];

export const mapEntryText = (t: MapTrade, sym: string, f: (v: number) => string): string => tradeText(NAME, t, sym, f, t.kind === 'jaws' ? 'jaws: into the volume gap' : 'range: turn at the value area edge');
export const mapExitText = (t: MapTrade, sym: string, f: (v: number) => string): string =>
  `${NAME} · ${t.dir === 1 ? 'long' : 'short'} closed (${t.exit === t.target ? 'target' : t.movedI === undefined ? 'stop' : 'moved stop'}) · ${sym} ${t.r! >= 0 ? '+' : ''}${t.r!.toFixed(2)}R · price ${f(t.exit!)}`;
export const mapValueText = (up: boolean, edge: number, sym: string, f: (v: number) => string): string => `${NAME} · close ${up ? 'above' : 'below'} the value area ${f(edge)} · ${sym} · it is ${up ? 'support' : 'resistance'} now`;

/** Where price stands, in words. */
export function mapWords(s: MapState, f: (v: number) => string): string {
  const j = s.jaws.find((q) => q.low === s.cluster || q.high === s.cluster);
  if (j) return j.low === s.cluster ? `jaws: a close above ${f(j.low.vah)} opens the gap to ${f(j.high.val)}` : `jaws: a close below ${f(j.high.val)} opens the gap to ${f(j.low.vah)}`;
  if (s.where === 'inside') return s.overlap ? 'inside value, maps overlap: sideways likely' : 'inside value: range';
  return s.where === 'between' ? 'between two value areas' : s.where === 'above' ? 'above value: it is support' : 'below value: it is resistance';
}

const mix = (a: string, b: string, k: number): string => {
  const x = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16)), y = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16)), q = Math.max(0, Math.min(1, k));
  return `rgb(${x.map((v, i) => Math.round(v + (y[i] - v) * q)).join(',')})`;
};
/** Red shades inside a value area; outside it blue where there is little volume, purple where there is more. */
export function rowColour(m: ProfileMap, r: number, c: Pick<MapUi, 'cHigh' | 'cMid' | 'cLow'>): string {
  const p = m.lo + (r + 0.5) * m.step, v = m.rows[r] / m.max;
  return m.clusters.some((q) => p > q.val && p < q.vah) ? mix(c.cMid, c.cHigh, 0.45 + (v - 0.35) / 0.8) : mix(c.cLow, c.cMid, (v - 0.12) / 0.35);
}

export function mountProfileMap(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<MapUi>({
    app, id: ID, name: NAME, icon: '🗺️', defaults: MAP_UI, groups: MAP_GROUPS, perf: true,
    tip: 'up to five rolling volume maps with their value areas and POCs, and the Jaws trade through a volume gap.',
    note: 'Each map shows how much volume traded at each price between two points counted in bars back from the newest closed bar; it moves on with every close. Red = value area, about 70 % of the volume of its cluster. Yellow = point of control (POC); the longest is the main one. Purple = outside value, blue = little volume. A start below the stop paints a map from right to left. Jaws: two clusters with a wide, thin gap between them; a close out of one value area into the gap opens a trade towards the other, with the stop beyond the value area (or the POC). Range (off by default): price reaches an edge of the value area and closes back inside; the stop beyond that bar is our own choice. Trades use map 1 as it stood before the signal candle. Each candle\'s volume is spread evenly over its range. In a test on 30-minute BTC, ETH, SOL and gold (Nov and Dec 2026) the Jaws trades lost a little in total: it is a map first, not a proven edge. No spread or commission in the record. Closed bars only; not advice.',
  });
  const volume = chartVolume(app), run = toolCache<MapResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const p = pick<MapParams>(S, MAP_DEFAULTS), vb = volume(S.src, S.custom);
    if (!vb || vb.bars.length < 3) return { note: vb?.note };
    const sym = app.feed?.symbol ?? '';
    const got = run(`${JSON.stringify(p)}|${vb.key}`, () => vb.bars.slice(-BARS).map(toBar), (b) => runProfileMap(b, p), (r, b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const t = r.trades[r.trades.length - 1], out = r.trades.slice(-2).find((x) => x.exitI === li);
      if (S.aOut && out) say('info', mapExitText(out, sym, fmtP));
      if (S.aIn && t?.i === li) say('signal', mapEntryText(t, sym, fmtP) + dirSuffix(dirOf(ID), t));
      const q = S.aValue && li > 0 && r.maps[0]?.slot === 1 ? r.maps[0].clusters.find((c) => b[li - 1].c >= c.val && b[li - 1].c <= c.vah && (b[li].c > c.vah || b[li].c < c.val)) : undefined;
      if (q) say('info', mapValueText(b[li].c > q.vah, b[li].c > q.vah ? q.vah : q.val, sym, fmtP));
    });
    return { note: vb.note, p, ...got };
  };

  // The maps lie behind the candles.
  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d || !('bars' in d)) return;
    const { bars, res } = d;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      for (const m of res.maps) {
        const n = m.to - m.from, x0 = w.X(m.flip ? m.to : m.from), way = m.flip ? -1 : 1;
        if (w.X(m.to) < 0 || w.X(m.from) > tr.plotRight) continue;
        // Lines end on whole candles; the biggest one spans the map.
        const line = (r: number, c: string, width: number) => {
          const len = Math.round((m.rows[r] / m.max) * n) * w.bw;
          if (!len) return;
          const y = Math.round(tr.pToY(m.lo + (r + 0.5) * m.step));
          g.fillStyle = c;
          g.fillRect(way === 1 ? x0 : x0 - len, y, len, width);
        };
        m.rows.forEach((_, r) => line(r, rowColour(m, r, S), 1));
        for (const q of m.clusters) line(Math.floor((q.poc - m.lo) / m.step), S.cPoc, 1.5);
      }
    });
  };

  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (d?.note) drawNotice(g, tr, ID, `${NAME}: ${d.note}`);
    if (!d || !('bars' in d)) return;
    const { bars, res, p } = d, li = bars.length - 1;
    const wanted = MAP_SLOTS.filter((k) => p[`on${k}`]).length;
    if (res.maps.length < wanted) drawNotice(g, tr, ID, `${NAME}: ${res.maps.length} of ${wanted} maps, the chart has only ${bars.length} closed candles`);
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      if (S.prices)
        for (const m of res.maps)
          for (const q of m.clusters) {
            const len = Math.round((q.vol / m.max) * (m.to - m.from)) * w.bw, x = m.flip ? w.X(m.to) - len : w.X(m.from) + len;
            note(g, fmtP(q.poc), x, tr.pToY(q.poc), S.cPoc, m.flip ? 'left' : 'right');
          }
      if (!S.marks) return;
      const flipped = dirFlipped(ID);
      for (const t of res.trades) {
        if ((t.exitI ?? li) < w.i0 || t.i > w.i1) continue;
        const c = t.dir === 1 ? S.cUp : S.cDown;
        if (!flipped) {
          const x0 = w.X(t.i), x1 = w.X(t.exitI ?? li) + w.bw / 2, xm = t.movedI === undefined ? x1 : w.X(t.movedI) + w.bw / 2;
          hLine(g, tr, x0, x1, t.entry, '#9e9e9e', 1, [2, 3]);
          hLine(g, tr, x0, xm, t.stop, S.cDown, 1, [6, 4]);
          if (t.moved !== undefined) hLine(g, tr, xm, x1, t.moved, S.cDown, 1, [6, 4]);
          hLine(g, tr, x0, x1, t.target, S.cUp, 1, [6, 4]);
          if (t.exitI !== undefined) cross(g, w.X(t.exitI), tr.pToY(t.exit!), t.win ? S.cUp : S.cDown);
        }
        if (w.inView(t.i)) tag(g, w.X(t.i), tr.pToY(t.dir === 1 ? bars[t.i].l : bars[t.i].h) + t.dir * 14, t.dir === 1 ? 'LONG' : 'SHORT', c);
      }
    });
    const s = mapState(res, bars[li].c, p);
    if (S.table && s) {
      const m = res.maps[0], q = s.cluster ?? mainCluster(m), col = (v: number) => (v > 0 ? S.cUp : v < 0 ? S.cDown : '#ffffff'), t = res.trades[res.trades.length - 1];
      drawTable(g, tr, ID, 'PROFILE MAP', [
        ['Now', mapWords(s, fmtP), s.where === 'above' ? S.cUp : s.where === 'below' ? S.cDown : '#ffffff'],
        ['Main POC', fmtP(mainCluster(m).poc), S.cPoc],
        [s.cluster ? 'Value area, price inside' : 'Main value area', `${fmtP(q.val)} – ${fmtP(q.vah)}`],
        ['Maps forming', s.trend === 1 ? 'higher' : s.trend === -1 ? 'lower' : 'mixed', col(s.trend)],
        ...(s.build ? [['Newer cluster in map', s.build === 1 ? 'higher' : 'lower', col(s.build)]] as const : []),
        ...(t && t.exitI === undefined ? [['Open trade', `${t.dir === 1 ? 'LONG' : 'SHORT'} ${fmtP(t.entry)} · SL ${fmtP(t.moved ?? t.stop)} · TP ${fmtP(t.target)}`, col(t.dir)]] as const : []),
      ]);
    }
    const closed = res.trades.filter((t) => t.exitI !== undefined), of = (k: MapTrade['kind']) => {
      const v = closed.filter((t) => t.kind === k);
      return v.length ? `${v.filter((t) => t.win).length}/${v.length} · ${v.reduce((a, t) => a + t.r!, 0).toFixed(2)}R` : '–';
    };
    tradePanel(g, tr, app, ID, 'PROFILE MAP', res, bars, res.trades, () => S.enabled, [['JAWS (WON / R)', of('jaws')], ['RANGE (WON / R)', of('range')]]);
  };
}
