/**
 * Collapses the Indicators ribbon pane's overlay groups (Order flow, Institutional, Models and the
 * indicator suites) into one row of dropdown buttons, so the ribbon stays readable on normal-width
 * windows. The original group contents are moved — not cloned — into each dropdown menu, so every
 * checkbox id, toggle and ⚙ settings popover keeps working unchanged.
 *
 * Usage (after every module that adds ribbon groups has mounted):
 *   import { mountRibbonDropdowns } from './ui/ribbonDropdowns';
 *   mountRibbonDropdowns();
 */

/** Groups kept as-is (indicator templates); Indicators and Favourites become dropdowns like the rest. */
const KEEP = new Set(['Templates', 'CHART']);

const ICONS: Record<string, string> = {
  'Order flow': '▥',
  Institutional: '🏦',
  Models: '🧮',
  'Order-flow suite': '⚡',
  'Levels & sessions': '≡',
  'Flow & structure': '⚖',
  Risk: '🛡',
  'Profiles & VWAP': '📊',
  'Structure & sessions': '🏛',
  'Delta & pressure': 'Δ',
  'Cross-market': 'ρ',
  'Trade manager': '🎯',
  // Chart ribbon.
  Style: '🕯',
  'Price scale': '↕',
  Crosshair: '✛',
  Compare: '⇄',
  'Bar replay': '⏪',
  Time: '🕘',
  Timeframe: '⏱',
  Display: '🖥',
  Colours: '🎨',
};

const CSS = `
.rdd-group .rrow { gap: 4px; }
.rdd-btn { position: relative; min-width: 64px; }
.rdd-btn .rdd-caret { font-size: 9px; font-style: normal; opacity: .7; margin-left: 3px; }
.rdd-btn .rdd-count { position: absolute; top: 2px; right: 3px; min-width: 14px; height: 14px; padding: 0 3px; border-radius: 7px;
  background: var(--accent); color: #1a1000; font-size: 9px; font-weight: 700; line-height: 14px; }
.rdd-btn .rdd-count:empty { display: none; }
.rdd-btn.open { background: #2c1d14; border-color: var(--accent); }
.rdd-menu { position: fixed; z-index: 1500; background: var(--panel); border: 1px solid var(--border); border-top: 2px solid var(--accent);
  border-radius: 0 0 6px 6px; box-shadow: 0 10px 28px rgba(0,0,0,.55); padding: 8px 10px; max-height: 70vh; overflow: auto; }
.rdd-menu h5 { margin: 0 0 6px; font-size: 11px; color: var(--accent); letter-spacing: .3px; text-transform: uppercase; }
.rdd-menu .rcol2 { gap: 6px; }
.rdd-menu .rcol2 label { color: var(--text); }
.rdd-menu .rrow { display: grid; grid-template-columns: repeat(3, auto); gap: 6px; }
.rdd-menu .ofsGrid { grid-template-columns: repeat(2, auto); gap: 6px; }
`;

/** A switched-on tool button: "on" or "active", or the tool's own class ("ct-on", "icc-on"). */
export const isOnClass = (cls: string): boolean => /(?:^|[\s-])on(?:\s|$)|(?:^|\s)active(?:\s|$)/.test(cls);
/** Scan, settings and performance buttons can be lit too, but they are not indicators. */
export const isToolButton = (id: string, cls: string): boolean => !/(?:scan|settings?|set|perf)btn$/i.test(id) && !/(?:^|\s)mps-gear(?:\s|$)/.test(cls);
/** Keeps the yellow number on a menu's button: how many of its indicators and strategies are switched on (blank for none). */
export function countOn(menu: HTMLElement, out: HTMLElement): void {
  const refresh = () => {
    const boxes = menu.querySelectorAll('input[type=checkbox]:checked').length;
    const n = boxes + Array.from(menu.querySelectorAll('button, .ofsItem')).filter((x) => isOnClass(x.className) && isToolButton(x.id, x.className) && !x.parentElement?.closest('.ofsItem')).length;
    const text = n ? String(n) : '';
    if (out.textContent === text) return;
    out.textContent = text;
    out.title = n ? `${n} switched on in this menu` : '';
  };
  refresh();
  menu.addEventListener('change', refresh);
  new MutationObserver(refresh).observe(menu, { subtree: true, attributes: true, attributeFilter: ['class'] });
}

/** keep: group captions left as they are; caption: label under the dropdown row; plain: settings menus (no data-quality badges). */
export function mountRibbonDropdowns(paneSel = '[data-rpane="indicators"]', opts: { keep?: string[]; caption?: string; plain?: boolean } = {}): void {
  const keep = opts.keep ? new Set(opts.keep) : KEEP;
  const pane = document.querySelector<HTMLElement>(paneSel);
  if (!pane || pane.querySelector('.rdd-group')) return;
  if (!document.getElementById('rdd-style')) {
    const st = document.createElement('style');
    st.id = 'rdd-style';
    st.textContent = CSS;
    document.head.append(st);
  }

  const groups = Array.from(pane.querySelectorAll<HTMLElement>(':scope > .rgroup')).filter((g) => {
    const cap = g.querySelector(':scope > .rcap')?.textContent?.trim() ?? '';
    return cap && !keep.has(cap);
  });
  if (!groups.length) return;

  const host = document.createElement('div');
  host.className = 'rgroup rdd-group';
  const row = document.createElement('div');
  row.className = 'rrow';
  const cap = document.createElement('div');
  cap.className = 'rcap';
  cap.textContent = opts.caption ?? 'Overlays & suites';
  host.append(row, cap);
  groups[0].before(host);

  let openMenu: { btn: HTMLElement; menu: HTMLElement } | undefined;
  const close = () => {
    if (!openMenu) return;
    openMenu.menu.hidden = true;
    openMenu.btn.classList.remove('open');
    openMenu = undefined;
  };

  for (const g of groups) {
    const title = g.querySelector(':scope > .rcap')!.textContent!.trim();
    const menu = document.createElement('div');
    menu.className = opts.plain ? 'rdd-menu rdd-plain' : 'rdd-menu';
    menu.hidden = true;
    const h = document.createElement('h5');
    h.textContent = title;
    menu.append(h);
    for (const child of Array.from(g.children)) if (!child.classList.contains('rcap')) menu.append(child);
    document.body.append(menu);
    g.remove();

    const btn = document.createElement('button');
    btn.className = 'rbig rdd-btn';
    btn.title = `${title}: click to show the list`;
    const ic = document.createElement('span');
    ic.textContent = ICONS[title] ?? '▾';
    const label = document.createElement('div');
    const caret = document.createElement('i');
    caret.className = 'rdd-caret';
    caret.textContent = '▾';
    label.append(title, caret);
    const count = document.createElement('b');
    count.className = 'rdd-count';
    btn.append(ic, label, count);
    row.append(btn);

    countOn(menu, count);

    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const wasOpen = openMenu?.menu === menu;
      close();
      if (wasOpen) return;
      menu.hidden = false;
      const r = btn.getBoundingClientRect();
      menu.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - menu.offsetWidth - 4))}px`;
      menu.style.top = `${r.bottom + 2}px`;
      btn.classList.add('open');
      openMenu = { btn, menu };
    });
  }

  // Close on outside click; clicks inside the menu or a suite's settings popover keep it open.
  document.addEventListener('mousedown', (e) => {
    const t = e.target as HTMLElement | null;
    if (!openMenu || !t) return;
    if (openMenu.menu.contains(t) || openMenu.btn.contains(t) || t.closest('.ofsPop, .mps-pop')) return;
    close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  window.addEventListener('resize', close);
  // Switching ribbon tabs hides the pane: hide the open menu too.
  new MutationObserver(() => {
    if (pane.hidden) close();
  }).observe(pane, { attributes: true, attributeFilter: ['hidden'] });
}
