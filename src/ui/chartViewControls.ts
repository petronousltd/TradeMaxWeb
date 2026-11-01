/**
 * View ribbon → "Chart clarity" group:
 *  - Chart density (Clean / Normal / Detailed, default Normal; remembered in localStorage and saved with
 *    workspaces): scales how many labels, zones, big prints and history objects every layer shows;
 *  - Clean chart: offers to save the current setup as the template "Before clean", then switches everything
 *    off except candles + volume profile + session VWAP;
 *  - Hide overlays (hotkey H): temporarily hides every overlay layer and the Info dock without changing any
 *    setting (press again to bring them back);
 *  - Info panels: expands / collapses the Info dock that hosts the suites' stat panels.
 */
import type { OrderflowApp } from '../app';
import type { ChartView } from './chart';
import { DENSITY_LEVELS, DensityLevel } from './labelBoard';
import { toggleInfoDock } from './infoDock';
import { materializeBuiltin } from './templates';
import type { TemplatesHandle } from './templatesMount';
import { templateParts } from './templateRegistry';

const DENSITY_KEY = 'trademax.chartDensity';
export const BEFORE_CLEAN = 'Before clean';

function readDensity(): DensityLevel {
  try {
    const v = localStorage.getItem(DENSITY_KEY);
    return (DENSITY_LEVELS as readonly string[]).includes(v ?? '') ? (v as DensityLevel) : 'normal';
  } catch {
    return 'normal';
  }
}

export function mountChartViewControls(ctx: { app: OrderflowApp; chart: ChartView; templates?: TemplatesHandle }): void {
  const { app, chart, templates } = ctx;
  const pane = document.querySelector<HTMLElement>('[data-rpane="view"]');
  if (!pane || pane.querySelector('#chartDensity')) return;

  const group = document.createElement('div');
  group.className = 'rgroup';
  group.innerHTML = `<div class="rrow">
      <label title="How much each overlay may draw: Clean = only the essentials near price, Detailed = everything">Chart density
        <select id="chartDensity">
          <option value="clean">Clean</option>
          <option value="normal">Normal</option>
          <option value="detailed">Detailed</option>
        </select>
      </label>
      <button class="rbig" id="profileToggle" title="Show / hide the volume profile on the right of the chart (POC, value area, buy/sell split). Same as Chart → Profile."><span>📊</span>Volume profile</button>
      <button class="rbig" id="cleanChart" title="Everything off except candles, volume profile and session VWAP (offers to save the current setup first)"><span>✨</span>Clean chart</button>
      <button class="rbig" id="hideOverlays" title="Hide every overlay and the Info panels for a moment, without changing settings (H)"><span>👁</span>Hide overlays</button>
      <button class="rbig" id="infoDockBtn" title="Expand / collapse the Info panels (opening range, IB, key levels, VWAP trend, risk…)"><span>ⓘ</span>Info panels</button>
    </div><div class="rcap">Chart clarity</div>`;
  pane.append(group);

  // ── Density ──
  const sel = group.querySelector<HTMLSelectElement>('#chartDensity')!;
  chart.density = readDensity();
  sel.value = chart.density;
  sel.addEventListener('change', () => {
    const v = (DENSITY_LEVELS as readonly string[]).includes(sel.value) ? (sel.value as DensityLevel) : 'normal';
    chart.density = v;
    try {
      localStorage.setItem(DENSITY_KEY, v);
    } catch {
      /* storage unavailable */
    }
    app.dirty = true;
  });

  // ── Volume profile (right-edge profile): toggle + remember the Chart → Profile choice across restarts ──
  const profileSel = document.getElementById('profile') as HTMLSelectElement | null;
  const profBtn = group.querySelector<HTMLButtonElement>('#profileToggle')!;
  const PROFILE_KEY = 'trademax.profile.v1';
  let lastOn = 'volume';
  const syncProfile = () => {
    const v = profileSel?.value ?? 'volume';
    if (v !== 'off') lastOn = v;
    profBtn.classList.toggle('active', v !== 'off');
    try {
      localStorage.setItem(PROFILE_KEY, v);
    } catch {
      /* storage unavailable */
    }
  };
  if (profileSel) {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(PROFILE_KEY);
    } catch {
      /* storage unavailable */
    }
    if (saved && saved !== profileSel.value && [...profileSel.options].some((o) => o.value === saved)) {
      profileSel.value = saved;
      profileSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    profileSel.addEventListener('change', syncProfile);
    syncProfile();
  }
  profBtn.addEventListener('click', () => {
    if (!profileSel) return;
    profileSel.value = profileSel.value === 'off' ? lastOn : 'off';
    profileSel.dispatchEvent(new Event('change', { bubbles: true }));
    app.dirty = true;
  });

  // ── Hide overlays (H) ──
  const hideBtn = group.querySelector<HTMLButtonElement>('#hideOverlays')!;
  const setHidden = (on: boolean) => {
    chart.hideOverlays = on;
    document.body.classList.toggle('tm-hide-overlays', on);
    hideBtn.classList.toggle('active', on);
    hideBtn.lastChild!.textContent = on ? 'Show overlays' : 'Hide overlays';
    app.dirty = true;
  };
  hideBtn.addEventListener('click', () => setHidden(!chart.hideOverlays));
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'h' && e.key !== 'H') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable)) return;
    setHidden(!chart.hideOverlays);
  });

  // ── Info dock ──
  const infoBtn = group.querySelector<HTMLButtonElement>('#infoDockBtn')!;
  infoBtn.addEventListener('click', () => infoBtn.classList.toggle('active', toggleInfoDock()));

  // ── Clean chart ──
  group.querySelector<HTMLButtonElement>('#cleanChart')!.addEventListener('click', () => {
    if (templates && confirm(`Save the current setup as the template "${BEFORE_CLEAN}" first?\n(OK = save then clean, Cancel = just clean)`)) {
      const prev = templates.store.list().find((t) => t.name === BEFORE_CLEAN && !t.builtin);
      if (prev) templates.store.overwrite(prev.id, templates.engine.capture());
      else templates.saveCurrent(BEFORE_CLEAN);
    }
    cleanChart(chart, templates);
    setHidden(false);
    app.pushEvent({ ts: Date.now(), level: 'info', text: '[View] Clean chart: candles + volume profile + session VWAP' });
  });
}

/** Everything off except candles + volume profile + session VWAP. */
export function cleanChart(chart: ChartView, templates?: TemplatesHandle): void {
  const spec = { id: 'cleanChart', name: 'Clean chart', description: '', indicators: [], on: { views: ['vwap'] }, patch: { views: { profile: 'volume' } } };
  const t = materializeBuiltin(spec, templateParts());
  if (templates) templates.engine.apply(t, 'replace');
  const candles = document.querySelector<HTMLInputElement>('input[name="mode"][value="candles"]');
  if (candles && !candles.checked) {
    candles.checked = true;
    candles.dispatchEvent(new Event('change', { bubbles: true }));
  }
  chart.invalidate();
}
