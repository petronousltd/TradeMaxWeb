/**
 * Chart tab → Chart type → "Positions": candles plus the Positions Profile (src/indicators/positionsProfile.ts,
 * drawn by positionsDraw.ts). Selecting it adds the indicator, hides the plain volume profile (they would overlap)
 * and keeps empty space right of the live candle for the people profile; any other chart type undoes all three.
 * A "Boxes" button next to it turns the long / short trade boxes on and off (the indicator's `boxes` input).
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
  // On / off button for the trade boxes, shown only while Positions is the chart type.
  const label = radio.closest('label');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = 'ppBoxes';
  btn.className = 'rbig';
  btn.title = 'Positions: show / hide the long and short trade boxes (entry on a defended node, stop past the band, target at the set reward : risk)';
  label?.after(btn);
  const boxesOn = () => inst()?.inputs.boxes !== false;
  const paint = () => {
    btn.hidden = !radio.checked;
    btn.innerHTML = `<span>${boxesOn() ? '▣' : '▢'}</span>Boxes ${boxesOn() ? 'on' : 'off'}`;
    btn.classList.toggle('active', boxesOn());
  };
  btn.addEventListener('click', () => {
    const i = inst();
    if (!i) return;
    mgr.update(i.id, { inputs: { ...i.inputs, boxes: !boxesOn() } });
    paintAll();
    app.dirty = true;
  });
  // Trade direction: with the setup / opposite (same R:R) / opposite mirror — cycles on click.
  const dir = document.createElement('button');
  dir.type = 'button';
  dir.id = 'ppDir';
  dir.className = 'rbig';
  dir.title = 'Positions: trade with the setup, or take the opposite side (same R:R, or mirror: stop at the old target). The Performance panel compares all three.';
  btn.after(dir);
  const DIRS = ['With the setup', 'Opposite, same R:R', 'Opposite, mirror (stop at old target)'];
  const SHORTD = ['With', 'Opposite', 'Mirror'];
  const paintDir = () => {
    const k = Math.max(0, DIRS.indexOf(String(inst()?.inputs.direction ?? DIRS[0])));
    dir.hidden = !radio.checked || !boxesOn();
    dir.innerHTML = `<span>${k ? '⇄' : '→'}</span>${SHORTD[k]}`;
    dir.classList.toggle('active', k > 0);
  };
  dir.addEventListener('click', () => {
    const i = inst();
    if (!i) return;
    const k = Math.max(0, DIRS.indexOf(String(i.inputs.direction ?? DIRS[0])));
    mgr.update(i.id, { inputs: { ...i.inputs, direction: DIRS[(k + 1) % 3] } });
    paintDir();
    app.dirty = true;
  });
  const paintAll = () => {
    paint();
    paintDir();
  };
  mgr.onChange(paintAll);
  for (const r of document.querySelectorAll<HTMLInputElement>('input[name="mode"]'))
    r.addEventListener('change', () => {
      sync();
      paintAll();
    });
  sync();
  paintAll();
}
