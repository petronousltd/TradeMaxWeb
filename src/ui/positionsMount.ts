/**
 * Chart tab → Chart type → "Positions": candles plus the Positions Profile (src/indicators/positionsProfile.ts,
 * drawn by positionsDraw.ts). Selecting it adds the indicator, hides the plain volume profile (they would overlap)
 * and keeps empty space right of the live candle for the people profile; any other chart type undoes all three.
 */
import type { OrderflowApp } from '../app';
import type { IndicatorManager } from '../indicators/manager';
import type { ChartView } from './chart';

const ID = 'positionsprofile';

export function mountPositionsChartType(ctx: { app: OrderflowApp; chart: ChartView; indicators: IndicatorManager }): void {
  const { app, chart, indicators: mgr } = ctx;
  const radio = document.querySelector<HTMLInputElement>('input[name="mode"][value="positions"]');
  if (!radio) return;
  const profileSel = document.getElementById('profile') as HTMLSelectElement | null;
  let saved: { future: number; profile?: string } | undefined;
  const inst = () => mgr.instances.find((i) => i.indicatorId === ID);
  const sync = () => {
    if (radio.checked) {
      if (!inst()) mgr.add(ID);
      if (!saved) {
        saved = { future: chart.futureBars, profile: profileSel?.value };
        if (profileSel && profileSel.value !== 'off') {
          profileSel.value = 'off';
          profileSel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }
      if (chart.futureBars < 60) chart.futureBars = 60;
    } else if (saved) {
      const i = inst();
      if (i) mgr.remove(i.id);
      chart.futureBars = saved.future;
      if (profileSel && saved.profile && profileSel.value === 'off') {
        profileSel.value = saved.profile;
        profileSel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      saved = undefined;
    }
    app.dirty = true;
  };
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="mode"]')) r.addEventListener('change', sync);
  sync();
}
