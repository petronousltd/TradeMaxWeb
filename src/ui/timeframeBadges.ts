/**
 * Animated timeframe badges on every tool of the "Indicators & Strategies" tab: three small moving candles and the
 * chart timeframe to use the tool on ("5m–15m"). A tick and green = the chart is on a fitting timeframe now.
 * The ranges and where they come from: src/ui/timeframeGuide.ts (the tooltip says it).
 *
 * The visible text comes from CSS (attr), so an item's textContent — used to sort, search and count the menus —
 * stays the tool's plain name. Animation is transform-only, stops with prefers-reduced-motion, and costs nothing
 * while a menu is closed.
 *
 * Usage (main.ts, after mountRibbonCategories, before the ribbon is measured): mountTimeframeBadges();
 */
import { tfFit, tfText, tfTooltip, timeframeFor, type TfSpec } from './timeframeGuide';

const CSS = `
.tfb{display:inline-flex;align-items:center;gap:3px;flex:none;margin-left:6px;padding:0 5px;height:15px;border-radius:8px;border:1px solid color-mix(in srgb,currentColor 30%,transparent);font:600 9.5px/1 system-ui,sans-serif;font-style:normal;letter-spacing:.1px;white-space:nowrap;vertical-align:middle;opacity:.85;color:var(--muted,#8a94a6)}
.tfb::after{content:attr(data-tf)}
.tfb[data-fit="fit"]{color:#26a69a;opacity:1}
.tfb[data-fit="fit"]::after{content:attr(data-tf) " ✓"}
.tfb > b{display:block;width:2px;height:8px;border-radius:1px;background:currentColor;transform-origin:50% 100%;animation:tfbBar 1.5s ease-in-out infinite}
.tfb > b:nth-child(2){animation-delay:-.5s}
.tfb > b:nth-child(3){animation-delay:-1s}
@keyframes tfbBar{0%,100%{transform:scaleY(.35)}50%{transform:scaleY(1)}}
.rcat-items .rbig > .tfb,.rcat-items .ofsTog > .tfb,.rcat-items label > .tfb,.indRow > .tfb{margin-left:auto}
.rcat-menu .rcat-sec .ofsGrid{grid-template-columns:minmax(0,1fr)}
.rcat-menu .ofsItem .ofsTog{flex:1;display:flex;align-items:center}
.ofsItem.on .ofsTog > .tfb{color:inherit;opacity:1}
/* Tall ribbon buttons: icon, name, badge under each other. */
.rgroup:not(.org):not(.rdd-menu .rgroup) > .rrow > .rbig > .tfb{margin:0;height:9px;padding:0;border:0;font-size:8.5px}
@media (prefers-reduced-motion:reduce){.tfb > b{animation:none;transform:scaleY(.6)}.tfb > b:nth-child(2){transform:none}}
`;

/** The chart's candle length, ms (0 for tick / volume bars). */
export const chartTfMs = (): number => {
  const v = Number((document.getElementById('tf') as HTMLSelectElement | null)?.value);
  return Number.isFinite(v) ? v : 0;
};

const specs = new WeakMap<Element, TfSpec>();

function paint(el: HTMLElement, s: TfSpec, ms: number): void {
  const tip = tfTooltip(s, ms);
  if (el.title === tip) return;
  el.dataset.fit = tfFit(s, ms);
  el.title = tip;
  el.setAttribute('aria-label', `Timeframe: ${tip.split('\n')[0]}`);
}

function ensureCss(): void {
  if (document.getElementById('tfb-style')) return;
  const st = document.createElement('style');
  st.id = 'tfb-style';
  st.textContent = CSS;
  document.head.append(st);
}

export function timeframeBadge(s: TfSpec): HTMLElement {
  ensureCss();
  const el = document.createElement('i');
  el.className = 'tfb';
  el.setAttribute('role', 'img');
  el.dataset.tf = tfText(s);
  for (let k = 0; k < 3; k++) el.append(document.createElement('b'));
  specs.set(el, s);
  paint(el, s, chartTfMs());
  return el;
}

/** The item's own name: without badges, counters, selects and nested controls. */
export function nameOf(el: HTMLElement): string {
  const c = el.cloneNode(true) as HTMLElement;
  for (const x of Array.from(c.querySelectorAll('select,button,label,.tfb,.cnt,.rdd-count,[data-bm]'))) x.remove();
  return c.textContent ?? '';
}

/** Menus of the Chart tab's own settings, which use the same dropdowns. */
const CHART_MENUS = new Set(['Style', 'Price scale', 'Crosshair', 'Compare', 'Bar replay', 'Time', 'Timeframe', 'Display', 'Colours']);

/** Where a badge goes: every tool button and checkbox of the tab and its menus. */
function hosts(): HTMLElement[] {
  const out: HTMLElement[] = [];
  const pane = document.querySelector('[data-rpane="indicators"]');
  const roots = [pane, ...Array.from(document.querySelectorAll('.rdd-menu')).filter((m) => !CHART_MENUS.has(m.querySelector('h5')?.textContent?.trim() ?? ''))].filter((x): x is Element => !!x);
  for (const root of roots) {
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('label,button.rbig,button.ofsTog'))) {
      if (el.classList.contains('rdd-btn') || el.parentElement?.closest('label')) continue;
      if (el.tagName === 'LABEL' && !el.querySelector('input[type=checkbox]')) continue;
      out.push(el);
    }
  }
  return out;
}

/** Add the missing badges (modules may redraw their button, or add one later). Returns the names not in the guide. */
export function applyTimeframeBadges(): string[] {
  const missing: string[] = [];
  for (const el of hosts()) {
    if (el.querySelector(':scope > .tfb')) continue;
    const id = el.id || el.querySelector('input')?.id || '';
    const name = nameOf(el);
    const s = timeframeFor(id, name);
    if (s) el.append(timeframeBadge(s));
    else if (s === undefined) missing.push(`${id}|${name.trim()}`);
  }
  return missing;
}

export function mountTimeframeBadges(): void {
  ensureCss();
  applyTimeframeBadges();
  const repaint = () => {
    const ms = chartTfMs();
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('.tfb'))) {
      const s = specs.get(el);
      if (s) paint(el, s, ms);
    }
  };
  document.getElementById('tf')?.addEventListener('change', repaint);
  // Opening a menu or switching a tool: put back badges a module redrew, and follow a timeframe changed by code.
  document.addEventListener('click', (e) => {
    if (!(e.target as Element | null)?.closest?.('[data-rpane="indicators"],.rdd-menu,.rdd-btn')) return;
    setTimeout(() => {
      applyTimeframeBadges();
      repaint();
    }, 0);
  });
}
