/**
 * Indicators ribbon → Order-flow suite: a "FlowCast 12" item (src/indicators/flowCast.ts). The toggle adds / removes
 * the indicator on the chart; ⚙ opens its normal settings dialog. Joins the suite the same way hvnProfileMount does:
 * the plain Order-flow suite group at startup (before mountRibbonDropdowns collapses it), else the dropdown menu.
 */
import type { OrderflowApp } from '../app';
import type { IndicatorManager } from '../indicators/manager';
import type { ChartView } from './chart';
import { openSettingsDialog } from './indicatorDialog';

const ID = 'flowcast12';

export function mountFlowCast(ctx: { app: OrderflowApp; chart: ChartView; indicators: IndicatorManager }): void {
  const { app, chart } = ctx;
  const mgr = ctx.indicators;
  const inst = () => mgr.instances.find((i) => i.indicatorId === ID);
  // Room for the ghost projection: while FlowCast is on, keep H + 6 empty bars right of the live candle; the user's
  // own future-space setting comes back when it is switched off.
  let savedFuture: number | undefined;
  const ensureRoom = () => {
    const i = inst();
    if (!i?.visible) {
      if (savedFuture !== undefined) {
        chart.futureBars = savedFuture;
        savedFuture = undefined;
        app.dirty = true;
      }
      return;
    }
    const want = Math.round(Number(i.inputs.horizon ?? 50)) + 6;
    if (chart.futureBars < want) {
      if (savedFuture === undefined) savedFuture = chart.futureBars;
      chart.futureBars = want;
      app.dirty = true;
    }
  };
  const item = document.createElement('div');
  item.className = 'ofsItem fcItem';
  item.dataset.ofs = 'flowCast';
  const tog = document.createElement('button');
  tog.className = 'ofsTog';
  tog.textContent = 'FlowCast 12';
  tog.title = 'FlowCast 12 — out-of-sample forecast of the next candles (ghost candles, default 50) from order flow, VWAP / POC and liquidity pools, with its own hit-rate scorecard';
  const gear = document.createElement('button');
  gear.className = 'ofsGear';
  gear.textContent = '⚙';
  gear.title = 'FlowCast 12 settings';
  item.append(tog, gear);
  const paint = () => item.classList.toggle('on', !!inst()?.visible);
  tog.addEventListener('click', () => {
    const i = inst();
    if (i) mgr.remove(i.id);
    else mgr.add(ID);
    paint();
  });
  gear.addEventListener('click', (e) => {
    e.stopPropagation();
    const i = inst() ?? mgr.add(ID);
    paint();
    if (i) openSettingsDialog(mgr, i.id);
  });
  mgr.onChange(() => {
    paint();
    ensureRoom();
  });
  paint();
  ensureRoom();

  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  const groups = Array.from(pane?.querySelectorAll<HTMLElement>('.rgroup.ofsGroup') ?? []);
  const ofsGroup = groups.find((g) => g.querySelector(':scope > .rcap')?.textContent?.trim() === 'Order-flow suite');
  const menu = Array.from(document.querySelectorAll<HTMLElement>('.rdd-menu')).find((m) => m.querySelector(':scope > h5')?.textContent?.trim() === 'Order-flow suite');
  const target = ofsGroup?.querySelector<HTMLElement>('.ofsGrid') ?? menu?.querySelector<HTMLElement>('.ofsGrid') ?? menu;
  target?.append(item);
}
