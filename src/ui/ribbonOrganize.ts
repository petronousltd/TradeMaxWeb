/**
 * One "Indicators & Strategies" ribbon tab. Commands of the same kind that other modules mount on different tabs
 * (indicator suites on Indicators, Options levels and Strategies on Tools, Setups on Home, Profile on Chart, the
 * Volume-profile toggle on View, research desks on Analysis) are MOVED — not cloned — into named groups:
 *
 *   Indicators · Order flow · Levels & profiles · Signals & models · Options levels · Strategies
 *
 * The research desks (Analysis → Arb & Vol: Funding, Options & vol, Exec algos) move to Tools as "Research".
 *
 * Moving keeps every element's id and listeners, so nothing else changes. The emptied Analysis tab is hidden.
 * Run last (after every module that adds ribbon groups, before mountCommandIcons).
 */

/** Indicators-tab dropdown titles (ribbonDropdowns buttons) → target group. Unlisted dropdowns go to "Signals & models". */
const DROPDOWN_GROUP: Record<string, string> = {
  Indicators: 'Indicators',
  Favourites: 'Indicators',
  'Order flow': 'Order flow',
  'Order-flow suite': 'Order flow',
  'Delta & pressure': 'Order flow',
  'Flow & structure': 'Order flow',
  Institutional: 'Order flow',
  'Profiles & VWAP': 'Levels & profiles',
  'Levels & sessions': 'Levels & profiles',
  'Structure & sessions': 'Levels & profiles',
  Models: 'Signals & models',
  'Reversal engines': 'Signals & models',
  'Cross-market': 'Signals & models',
  Risk: 'Strategies',
  'Trade manager': 'Strategies',
};

const ORDER = ['Indicators', 'Order flow', 'Levels & profiles', 'Signals & models', 'Options levels', 'Strategies'];

// Compact two-row layout so the whole tab fits a normal window without scrolling.
const CSS = `
[data-rpane="indicators"] .rgroup.org{flex:none}
[data-rpane="indicators"] .rgroup.org .rrow{display:grid;grid-auto-flow:column;grid-template-rows:repeat(2,auto);grid-auto-columns:max-content;gap:2px 2px;align-items:center}
[data-rpane="indicators"] .rgroup.org .rbig{flex-direction:row;min-width:0;height:27px;padding:1px 6px;gap:4px;justify-content:flex-start;font-size:11px;white-space:nowrap}
[data-rpane="indicators"] .rgroup.org .rbig > span{font-size:14px;line-height:1}
[data-rpane="indicators"] .rgroup.org .rbig img{width:16px;height:16px}
[data-rpane="indicators"] .rgroup.org .rbig .rdd-count{top:-3px;right:-3px}
[data-rpane="indicators"] .rgroup.org .rbig > div{display:inline}
[data-rpane="indicators"] .rgroup.org select{max-width:150px}
`;

export function mountRibbonOrganize(): void {
  const pane = document.querySelector<HTMLElement>('[data-rpane="indicators"]');
  if (!pane || pane.dataset.organized) return;
  pane.dataset.organized = '1';
  if (!document.getElementById('rorg-style')) {
    const st = document.createElement('style');
    st.id = 'rorg-style';
    st.textContent = CSS;
    document.head.append(st);
  }
  const tab = document.querySelector<HTMLElement>('.rtab[data-rtab="indicators"]');
  if (tab) {
    tab.textContent = 'Indicators & Strategies';
    tab.title = 'Every indicator, level, signal engine and strategy in one place';
  }

  // Target groups, in order.
  const groups = new Map<string, HTMLElement>();
  for (const name of ORDER) {
    const g = document.createElement('div');
    g.className = 'rgroup org rdd-group';
    g.dataset.org = name;
    g.innerHTML = `<div class="rrow"></div><div class="rcap"></div>`;
    g.querySelector('.rcap')!.textContent = name;
    groups.set(name, g);
  }
  const row = (name: string) => groups.get(name)!.querySelector<HTMLElement>('.rrow')!;
  const capOf = (g: Element) => g.querySelector(':scope > .rcap')?.textContent?.trim() ?? '';
  const groupIn = (rpane: string, caption: string) =>
    Array.from(document.querySelectorAll<HTMLElement>(`[data-rpane="${rpane}"] > .rgroup`)).find((g) => capOf(g) === caption);
  /** Moves the controls of a whole group (its rows) into a target group. */
  const absorb = (src: HTMLElement | undefined, name: string) => {
    if (!src) return;
    for (const r of Array.from(src.children)) if (!r.classList.contains('rcap')) row(name).append(...Array.from(r.children));
    src.remove();
  };

  // 1. Indicators-tab dropdowns (one collapsed "Overlays & suites" group) → split by kind.
  for (const btn of Array.from(pane.querySelectorAll<HTMLElement>('.rdd-btn'))) {
    const title = (btn.title.split(':')[0] ?? '').trim();
    row(DROPDOWN_GROUP[title] ?? 'Signals & models').append(btn);
    // "Risk" overlays sit next to the Setups "Risk" (sizing) button: name them apart.
    if (title === 'Risk') {
      const label = btn.querySelector('div');
      if (label?.firstChild) label.firstChild.textContent = 'Risk overlays';
    }
  }
  for (const g of Array.from(pane.querySelectorAll<HTMLElement>(':scope > .rgroup'))) if (!g.classList.contains('org') && !g.querySelector('button, select, input, label')) g.remove();
  // Indicator templates join the Indicators group.
  absorb(groupIn('indicators', 'Templates'), 'Indicators');

  // 2. Volume / TPO profile (Chart) + the Volume-profile toggle (View → Chart clarity).
  absorb(groupIn('chartR', 'Profile'), 'Levels & profiles');
  const vpToggle = Array.from(document.querySelectorAll<HTMLElement>('[data-rpane="view"] .rgroup button')).find((b) => /volume profile/i.test(b.textContent ?? ''));
  if (vpToggle) row('Levels & profiles').append(vpToggle);

  // 3. Options levels and Strategies (Tools), Setups / Rank / Risk (Home), research desks (Analysis).
  absorb(groupIn('toolsR', 'Options levels'), 'Options levels');
  absorb(groupIn('toolsR', 'Strategies'), 'Strategies');
  // Setups / Rank / Risk go INTO the existing "Strategies ▾" dropdown. The whole group is moved (not its buttons):
  // its click handler is attached to the group, so moving only the buttons left them dead.
  const setups = groupIn('home', 'Setups');
  const stratDrop = document.querySelector<HTMLElement>('.stDrop');
  const stratHead = stratDrop?.querySelector<HTMLElement>('.stHead');
  if (setups && stratDrop && stratHead) {
    setups.querySelector<HTMLElement>(':scope > .rcap')?.setAttribute('hidden', '');
    setups.style.cssText = 'display:block;padding:4px 0 6px;margin:0 0 6px;border-bottom:1px solid var(--border)';
    const r = setups.querySelector<HTMLElement>(':scope > .rrow');
    if (r) r.style.cssText = 'display:flex;gap:6px';
    stratHead.after(setups);
    // Opening Setups / Rank / Risk closes the Strategies menu.
    setups.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('[data-sm-open]')) stratDrop.hidden = true;
    });
  } else absorb(setups, 'Strategies');
  // Research desks (Funding, Options & vol, Exec algos) are panels, not indicators: they move to Tools.
  const research = groupIn('analysis', 'Arb & Vol');
  const tools = document.querySelector<HTMLElement>('[data-rpane="toolsR"]');
  if (research && tools) {
    research.querySelector(':scope > .rcap')!.textContent = 'Research';
    tools.prepend(research);
  }

  // Place the groups (skip empty ones) before anything left in the pane.
  const first = pane.firstElementChild;
  for (const name of ORDER) {
    const g = groups.get(name)!;
    if (row(name).childElementCount) pane.insertBefore(g, first);
  }

  // The Analysis tab has nothing left: hide it (its pane stays for any late module).
  const analysis = document.querySelector<HTMLElement>('[data-rpane="analysis"]');
  if (analysis && !analysis.querySelector('.rgroup button')) document.querySelector<HTMLElement>('.rtab[data-rtab="analysis"]')?.setAttribute('hidden', '');
}
