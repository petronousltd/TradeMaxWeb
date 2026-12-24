/**
 * Supply Demand Zones on the chart — Indicators & Strategies → Market structure. Draws src/indicators/supplyDemand.ts (the user's Pine script "Supply & Demand Zones").
 *
 * Usage (main.ts): mountSupplyDemand({ app, chart });
 */
import type { OrderflowApp } from '../app';
import { runSupplyDemand, SD_DEFAULTS, type SdParams } from '../indicators/supplyDemand';
import type { ChartView } from './chart';
import { chartTool, closedBars, drawTable, inPlot, note, pick, toolCache, type ToolGroups, viewOf, zone } from './chartTool';

const ID = 'supply-demand-zones';
export type SdUi = SdParams & Record<'labels' | 'table' | 'aTest' | 'aBreak', boolean> & { enabled: boolean; extend: number; cSupply: string; cDemand: string; cBroken: string };
export const SD_UI: SdUi = { ...SD_DEFAULTS, enabled: false, labels: true, table: true, aTest: true, aBreak: true, extend: 50, cSupply: '#ff5252', cDemand: '#26a69a', cBroken: '#787b86' };
export const SD_GROUPS: ToolGroups<SdUi> = [
  ['Zones', [{ k: 'pivot', label: 'Pivot bars', num: [2, 200, 1] }, { k: 'max', label: 'Zones a side', num: [1, 20, 1] }, { k: 'extend', label: 'Shortest length (bars)', num: [5, 1000, 1] }, { k: 'min', label: 'Min size (× ATR, 0 = off)', num: [0, 20, 0.1] }]],
  ['Alerts', [{ k: 'aTest', label: 'Zone tested', type: 'check' }, { k: 'aBreak', label: 'Zone broken', type: 'check' }]],
  ['Show', [{ k: 'labels', label: 'Labels', type: 'check' }, { k: 'table', label: 'Table', type: 'check' }, { k: 'cSupply', label: 'Supply', type: 'color' }, { k: 'cDemand', label: 'Demand', type: 'color' }, { k: 'cBroken', label: 'Broken', type: 'color' }]],
];

export function mountSupplyDemand(ctx: { app: OrderflowApp; chart: ChartView }): void {
  const { app, chart } = ctx;
  const S = chartTool<SdUi>({
    app, id: ID, name: 'Supply Demand Zones', icon: '🧱', defaults: SD_UI, groups: SD_GROUPS,
    tip: 'zones at swing highs and lows: fresh, tested or broken.',
    note: 'A zone runs from the wick end of a confirmed swing to its body. It gets darker once a wick has tested it, and grey once a close breaks it. A swing is confirmed only after its pivot bars, so a zone is known that much later than its left edge. Marks only, no entries. Closed bars only.',
  });
  const run = toolCache<ReturnType<typeof runSupplyDemand>>(app);
  let fmtP = String as (v: number) => string;
  const prevO = chart.overlay;
  chart.overlay = (g, tr) => {
    prevO?.(g, tr);
    if (!S.enabled || tr.priceBased) return;
    if (tr.fmtPrice) fmtP = tr.fmtPrice;
    const cb = closedBars(app);
    if (!cb) return;
    const p = pick<SdParams>(S, SD_DEFAULTS);
    const { bars, res } = run(`${JSON.stringify(p)}|${cb.key}`, cb.bars, (b) => runSupplyDemand(b, p), (r, b, li) => {
      const say = (text: string) => app.pushEvent({ ts: Date.now(), level: 'info', text: `Supply Demand Zones · ${text} · ${app.feed?.symbol ?? ''} at ${fmtP(b[li].c)}` });
      for (const z of S.aTest ? r.tests.slice(-4) : []) if (z.tested === li) say(`${z.dir === 1 ? 'demand' : 'supply'} zone ${fmtP(z.bot)} to ${fmtP(z.top)} tested`);
      for (const z of S.aBreak ? r.breaks.slice(-4) : []) if (z.broken === li) say(`${z.dir === 1 ? 'demand' : 'supply'} zone ${fmtP(z.bot)} to ${fmtP(z.top)} broken`);
    });
    const li = bars.length - 1;
    inPlot(g, tr, () => {
      const w = viewOf(app, tr, bars);
      for (const z of res.zones) {
        const col = z.broken !== undefined ? S.cBroken : z.dir === 1 ? S.cDemand : S.cSupply;
        const x0 = w.X(z.i);
        zone(g, tr, x0, w.X(z.broken ?? Math.max(li, z.i + S.extend)), z.top, z.bot, col, z.broken !== undefined ? 0.12 : z.tested !== undefined ? 0.3 : 0.15, 0.9);
        if (S.labels && z.broken === undefined) note(g, z.dir === 1 ? 'Demand' : 'Supply', Math.max(4, x0), tr.pToY(z.dir === 1 ? z.bot : z.top), col, 'left', -z.dir);
      }
    });
    if (S.table) {
      const fresh = (d: number) => String(res.zones.filter((z) => z.dir === d && z.tested === undefined && z.broken === undefined).length);
      drawTable(g, tr, ID, 'SUPPLY DEMAND ZONES', [['Fresh supply', fresh(-1), S.cSupply], ['Fresh demand', fresh(1), S.cDemand], ['All zones', String(res.zones.length)]]);
    }
  };
}
