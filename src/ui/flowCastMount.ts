/**
 * Indicators ribbon → Order-flow suite: "FlowCast" (50-candle ghost projection to the institutional target) and
 * "FlowCast 12 classic" (the original 12-candle cone) items, src/indicators/flowCast.ts. Each toggle adds / removes
 * its indicator on the chart; ⚙ opens its normal settings dialog. Joins the suite the same way hvnProfileMount does:
 * the plain Order-flow suite group at startup (before mountRibbonDropdowns collapses it), else the dropdown menu.
 */
import type { OrderflowApp } from '../app';
import type { IndicatorManager } from '../indicators/manager';
import type { ChartView } from './chart';
import { openSettingsDialog } from './indicatorDialog';

const ITEMS = [
  { id: 'flowcast12', label: 'FlowCast', ofs: 'flowCast', tip: 'FlowCast — out-of-sample forecast of the next candles (ghost candles, default 50) heading to the liquidity the order flow points at, with its own hit-rate scorecard' },
  { id: 'flowcast12c', label: 'FlowCast 12 classic', ofs: 'flowCastClassic', tip: 'FlowCast 12 (classic) — the original 12-candle probability cone with the dotted model-median path and the scorecard' },
];

export function mountFlowCast(ctx: { app: OrderflowApp; chart: ChartView; indicators: IndicatorManager }): void {
  const { app, chart } = ctx;
  const mgr = ctx.indicators;
  const instOf = (id: string) => mgr.instances.find((i) => i.indicatorId === id);
  // Room for the projection: while any FlowCast is on, keep its horizon + 6 empty bars right of the live candle; the
  // user's own future-space setting comes back when they are all off.
  let savedFuture: number | undefined;
  const ensureRoom = () => {
    const on = ITEMS.map((x) => instOf(x.id)).filter((i) => i?.visible);
    if (!on.length) {
      if (savedFuture !== undefined) {
        chart.futureBars = savedFuture;
        savedFuture = undefined;
        app.dirty = true;
      }
      return;
    }
    const want = Math.max(...on.map((i) => Math.round(Number(i!.inputs.horizon ?? 12)))) + 6;
    if (chart.futureBars < want) {
      if (savedFuture === undefined) savedFuture = chart.futureBars;
      chart.futureBars = want;
      app.dirty = true;
    }
  };

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const groups = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup.ofsGroup') ?? []);
  const ofsGroup = groups.find((g) => g.querySelector(':scope > .rcap')?.textContent?.trim() === 'Order-flow suite');
  const menu = Array.from(document.querySelectorAll<HTMLElement>('.rdd-menu')).find((m) => m.querySelector(':scope > h5')?.textContent?.trim() === 'Order-flow suite');
  const target = ofsGroup?.querySelector<HTMLElement>('.ofsGrid') ?? menu?.querySelector<HTMLElement>('.ofsGrid') ?? menu;

  const paints: Array<() => void> = [];
  for (const it of ITEMS) {
    const item = document.createElement('div');
    item.className = 'ofsItem fcItem';
    item.dataset.ofs = it.ofs;
    const tog = document.createElement('button');
    tog.className = 'ofsTog';
    tog.textContent = it.label;
    tog.title = it.tip;
    const gear = document.createElement('button');
    gear.className = 'ofsGear';
    gear.textContent = '⚙';
    gear.title = `${it.label} settings`;
    item.append(tog, gear);
    const paint = () => item.classList.toggle('on', !!instOf(it.id)?.visible);
    paints.push(paint);
    tog.addEventListener('click', () => {
      const i = instOf(it.id);
      if (i) mgr.remove(i.id);
      else mgr.add(it.id);
      paint();
    });
    gear.addEventListener('click', (e) => {
      e.stopPropagation();
      const i = instOf(it.id) ?? mgr.add(it.id);
      paint();
      if (i) openSettingsDialog(mgr, i.id);
    });
    target?.append(item);
  }
  const refresh = () => {
    for (const p of paints) p();
    ensureRoom();
  };
  mgr.onChange(refresh);
  refresh();
  // A background refit finished (src/workers/flowCast.worker.ts): redraw with the new fits.
  window.addEventListener('trademax:flowcast-ready', () => {
    for (const it of ITEMS) mgr.invalidateIndicator(it.id);
    app.dirty = true;
  });
}
