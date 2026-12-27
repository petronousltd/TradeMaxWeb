/**
 * Liquidity & Zone Master on the chart — Indicators & Strategies → ICT / SMC → FVG · OTE · zones. Draws
 * src/indicators/liquidityZones.ts: active and swept liquidity, supply and demand zones, and the sweep trades.
 *
 * Usage (main.ts): mountLiquidityZones({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { type Level, LZ_DEFAULTS, type LzEvent, type LzParams, type LzResult, type LzTrade, type LzWait, runLiquidityZones } from '../indicators/liquidityZones';
import { dirSuffix } from '../notify/dirAlert';
import type { ChartTransform, ChartView } from './chart';
import { chartTool, closedBars, drawTable, hLine, inPlot, note, pick, tag, toolCache, type ToolGroups, tradeMarks, tradeOutText, tradePanel, tradeText, viewOf, zone } from './chartTool';
import { dirOf } from './perfPanel';

const ID = 'liquidity-zones', NAME = 'Liquidity & Zone Master';
export type LzUi = LzParams & { enabled: boolean; past: number } & Record<'bsl' | 'ssl' | 'sweeps' | 'supply' | 'demand' | 'marks' | 'table' | 'aSweep' | 'aTouch' | 'aIn' | 'aOut', boolean> & Record<'cBsl' | 'cSsl' | 'cSupply' | 'cDemand', string>;
export const LZ_UI: LzUi = {
  ...LZ_DEFAULTS, enabled: false, past: 10, bsl: true, ssl: true, sweeps: true, supply: true, demand: true, marks: true, table: true, aSweep: true, aTouch: false, aIn: true, aOut: true,
  cBsl: '#f23645', cSsl: '#22c55e', cSupply: '#f23645', cDemand: '#26a65b',
};
export const LZ_GROUPS: ToolGroups<LzUi> = [
  ['Liquidity', [{ k: 'swingLen', label: 'Swing length (bars each side)', num: [2, 50, 1] }, { k: 'maxLevels', label: 'Active levels per side', num: [1, 15, 1] }, { k: 'bsl', label: 'Buy-side (above highs)', type: 'check' }, { k: 'ssl', label: 'Sell-side (below lows)', type: 'check' }, { k: 'sweeps', label: 'Sweeps', type: 'check' }, { k: 'past', label: 'Sweeps shown', num: [0, 100, 1] }]],
  ['Zones', [{ k: 'supply', label: 'Supply', type: 'check' }, { k: 'demand', label: 'Demand', type: 'check' }, { k: 'maxZones', label: 'Zones per side', num: [1, 10, 1] }, { k: 'zoneAtr', label: 'Max thickness (× ATR)', num: [0.1, 20, 'any'] }]],
  ['Trades', [{ k: 'marks', label: 'Show', type: 'check' }, { k: 'confirm', label: 'After a sweep', options: [['candle', 'wait for a rejection or engulfing candle'], ['none', 'enter at once']] }, { k: 'wait', label: 'Within (bars)', num: [0, 50, 1] }, { k: 'needZone', label: 'Only when the sweep reached a zone', type: 'check' }, { k: 'pad', label: 'Stop beyond the sweep by (× ATR)', num: [0, 10, 'any'] }, { k: 'target', label: 'Target', options: [['next', 'the next level or zone'], ['rr', 'reward : risk']] }, { k: 'minRr', label: 'Next target at least (R)', num: [0, 20, 'any'] }, { k: 'rr', label: 'Reward : risk', num: [0.1, 50, 'any'] }]],
  ['Alerts', [{ k: 'aSweep', label: 'Sweep', type: 'check' }, { k: 'aTouch', label: 'Zone touched', type: 'check' }, { k: 'aIn', label: 'Entry', type: 'check' }, { k: 'aOut', label: 'Trade closed', type: 'check' }]],
  ['Style', [{ k: 'table', label: 'Table', type: 'check' }, { k: 'cBsl', label: 'Buy-side', type: 'color' }, { k: 'cSsl', label: 'Sell-side', type: 'color' }, { k: 'cSupply', label: 'Supply', type: 'color' }, { k: 'cDemand', label: 'Demand', type: 'color' }]],
];

export const lzTail = (t: Pick<LzTrade, 'dir' | 'how'>): string => `${t.dir === 1 ? 'sell-side' : 'buy-side'} sweep${t.how === 'sweep' ? '' : `, ${t.how} candle`}`;
export const lzEntryText = (t: LzTrade, sym: string, f: (v: number) => string): string => tradeText(NAME, t, sym, f, lzTail(t));
export const lzEventText = (e: LzEvent, sym: string, f: (v: number) => string): string =>
  e.kind === 'sweep' ? `${NAME} · ${e.side === 1 ? 'buy-side' : 'sell-side'} liquidity swept · ${sym} · level ${f(e.level.p)}` : `${NAME} · price touched a ${e.side === 1 ? 'supply' : 'demand'} zone · ${sym} · ${f(e.zone.lo)} to ${f(e.zone.hi)}`;
export const lzWaitText = (w: LzWait): string => `${w.dir === 1 ? 'sell-side' : 'buy-side'} swept, waits for a ${w.dir === 1 ? 'bullish' : 'bearish'} candle`;
/** The nearest level on one side of a price. */
export const nearest = (levels: readonly Level[], side: 1 | -1, c: number): Level | undefined =>
  levels.filter((q) => q.side === side && (q.p - c) * side > 0).sort((m, n) => (m.p - n.p) * side)[0];

export function mountLiquidityZones(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<LzUi>({
    app, id: ID, name: NAME, icon: '🧲', defaults: LZ_UI, groups: LZ_GROUPS, perf: true,
    tip: 'liquidity above swing highs and below swing lows, their sweeps, and supply and demand zones.',
    note: 'Dashed red = buy-side liquidity above a swing high, dashed green = sell-side below a swing low. A sweep trades beyond the level and closes back inside; the level turns grey and dotted. A close beyond a level leaves it on the chart, as in the original. Red and green areas = supply and demand at the same swings; a close beyond the outer edge removes them. A swing is confirmed only after the bars on its right, so levels and zones appear that many bars late. The trades follow the author\'s steps: sweep, close back inside, a rejection or engulfing candle, stop beyond the sweep, target at the next level or zone. The numbers in them (half-candle wick, 3 bars, at least 1R) are our own. No spread or commission in the record. Levels, sweeps and zones: port of an open script by ReubenMiles (MPL 2.0). Closed bars only; not advice.',
  });
  const run = toolCache<LzResult>(app);
  let fmtP = String as (v: number) => string;
  const read = (tr: ChartTransform) => {
    if (!S.enabled || tr.priceBased) return undefined;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return undefined;
    const p = pick<LzParams>(S, LZ_DEFAULTS), sym = app.feed?.symbol ?? '';
    return run(`${JSON.stringify(p)}|${cb.key}`, cb.bars, (b) => runLiquidityZones(b, p), (r, _b, li) => {
      const say = (level: 'info' | 'signal', text: string) => app.pushEvent({ ts: Date.now(), level, text });
      const t = r.trades[r.trades.length - 1], out = r.trades.slice(-2).find((x) => x.exitI === li);
      if (S.aOut && out) say('info', tradeOutText(NAME, out, sym, fmtP(out.win ? out.target : out.stop)));
      for (const e of r.events) if (e.i === li && (e.kind === 'sweep' ? S.aSweep : S.aTouch)) say('info', lzEventText(e, sym, fmtP));
      if (S.aIn && t?.i === li) say('signal', lzEntryText(t, sym, fmtP) + dirSuffix(dirOf(ID), t));
    });
  };

  const prevU = chart.underlay;
  chart.underlay = (g, tr) => {
    prevU?.(g, tr);
    const d = read(tr);
    if (!d) return;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, d.bars);
      for (const z of d.res.zones) if (z.side === 1 ? S.supply : S.demand) zone(g, tr, w.X(z.i), tr.plotRight + 2, z.hi, z.lo, z.side === 1 ? S.cSupply : S.cDemand, 0.14, 0.6);
    });
  };
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    const d = read(tr);
    if (!d) return;
    const { bars, res } = d, li = bars.length - 1, c = bars[li].c;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars), shown = (q: Level) => (q.side === 1 ? S.bsl : S.ssl);
      for (const q of res.levels) {
        if (!shown(q)) continue;
        const col = q.side === 1 ? S.cBsl : S.cSsl;
        hLine(g, tr, w.X(q.i), w.X(li) + w.bw / 2, q.p, col, 1, [6, 4]);
        note(g, q.side === 1 ? 'BSL' : 'SSL', w.X(li) + w.bw / 2 + 4, tr.pToY(q.p), col, 'left');
      }
      if (S.sweeps && S.past) {
        const marked = new Set<string>();
        for (const q of res.swept.slice(-S.past)) {
          if (!shown(q)) continue;
          hLine(g, tr, w.X(q.i), w.X(q.sweptI!), q.p, '#8a8f9c', 1, [1, 3]);
          // Two levels taken by one candle: one label.
          const k = `${q.sweptI}|${q.side}`;
          if (marked.has(k) || !w.inView(q.sweptI!)) continue;
          marked.add(k);
          tag(g, w.X(q.sweptI!), tr.pToY(q.side === 1 ? bars[q.sweptI!].h : bars[q.sweptI!].l) - q.side * 14, q.side === 1 ? 'BSL SWEPT' : 'SSL SWEPT', q.side === 1 ? '#c62f3d' : '#1f8a4c');
        }
      }
      // Below the sweep labels, which often sit on the same candle.
      if (S.marks) tradeMarks(g, tr, w, ID, res.trades, bars, S.cDemand, S.cSupply, S.sweeps ? 16 : 0);
    });
    if (S.table) {
      const up = nearest(res.levels, 1, c), down = nearest(res.levels, -1, c), last = res.swept[res.swept.length - 1], inZone = res.zones.find((z) => c >= z.lo && c <= z.hi);
      drawTable(g, tr, ID, 'LIQUIDITY & ZONES', [
        ['Buy-side above', up ? fmtP(up.p) : '–', S.cBsl],
        ['Sell-side below', down ? fmtP(down.p) : '–', S.cSsl],
        ['Last sweep', last ? `${last.side === 1 ? 'Buy-side' : 'Sell-side'} (${li - last.sweptI!}b ago)` : '–', last ? (last.side === 1 ? S.cBsl : S.cSsl) : '#ffffff'],
        ['Price is', inZone ? `in ${inZone.side === 1 ? 'supply' : 'demand'}` : 'between zones'],
        ...(res.wait ? [['Set-up', res.wait.dir === 1 ? 'waits for a bullish candle' : 'waits for a bearish candle', '#ff9800']] as const : []),
      ]);
    }
    tradePanel(g, tr, app, ID, 'LIQUIDITY & ZONES', res, bars, res.trades, () => S.enabled);
  };
}
