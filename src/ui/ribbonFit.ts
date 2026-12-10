/**
 * Ribbon fit — no horizontal scrolling on any ribbon tab. When a tab's groups do not fit the window, the groups at
 * the right end move (the real elements, so every button, checkbox and listener keeps working) into a "⋯ More"
 * group at the end of the tab, which opens them as a glass panel. Re-fits on window resize, tab switch and when a
 * module adds groups later. Wider window → the groups come back to the ribbon in their original order.
 *
 * Usage (main.ts, after every ribbon group and mountRibbonDropdowns): mountRibbonFit();
 */

const CSS = `
.rfit-more .rrow { justify-content: center; }
.rfit-btn { min-width: 58px; }
.rfit-btn.open { background: rgba(245,179,1,.12); border-color: rgba(245,179,1,.55); }
.rfit-menu { position: fixed; z-index: 1400; display: flex; flex-wrap: wrap; align-items: stretch; gap: 0; padding: 6px 4px;
  max-width: min(92vw, 1100px); max-height: 70vh; overflow: auto; background: var(--panel); border: 1px solid var(--border); border-radius: 10px;
  box-shadow: 0 18px 48px rgba(0,0,0,.55); }
.rfit-menu > .rgroup { border-right: 1px solid var(--border); margin: 2px 0; }
.rfit-menu > .rgroup:last-child { border-right: 0; }
`;

interface PaneState {
  pane: HTMLElement;
  more: HTMLElement;
  btn: HTMLButtonElement;
  menu: HTMLElement;
  /** Groups moved into the menu, in ribbon order, with the placeholder that keeps each one's place. */
  moved: HTMLElement[];
  marks: Map<HTMLElement, Comment>;
}

export function mountRibbonFit(): void {
  if (!document.getElementById('rfit-style')) {
    const st = document.createElement('style');
    st.id = 'rfit-style';
    st.textContent = CSS;
    document.head.append(st);
  }
  const states: PaneState[] = [];
  let open: PaneState | undefined;
  const close = () => {
    if (!open) return;
    open.menu.hidden = true;
    open.btn.classList.remove('open');
    open = undefined;
  };

  for (const pane of Array.from(document.querySelectorAll<HTMLElement>('.rpane'))) {
    const more = document.createElement('div');
    more.className = 'rgroup rfit-more';
    more.hidden = true;
    more.innerHTML = '<div class="rrow"><button class="rbig rfit-btn" title="More commands that do not fit the window"><span>⋯</span>More ▾</button></div><div class="rcap">More</div>';
    const btn = more.querySelector('button')!;
    const menu = document.createElement('div');
    menu.className = 'rfit-menu';
    menu.hidden = true;
    document.body.append(menu);
    pane.append(more);
    const st: PaneState = { pane, more, btn, menu, moved: [], marks: new Map() };
    states.push(st);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const was = open === st;
      close();
      if (was) return;
      menu.hidden = false;
      const r = btn.getBoundingClientRect();
      menu.style.top = `${r.bottom + 4}px`;
      menu.style.left = `${Math.max(6, Math.min(window.innerWidth - menu.offsetWidth - 6, r.right - menu.offsetWidth))}px`;
      btn.classList.add('open');
      open = st;
    });
  }

  /** The tab's own groups (not the More group). */
  const groupsOf = (st: PaneState) => Array.from(st.pane.querySelectorAll<HTMLElement>(':scope > .rgroup')).filter((g) => g !== st.more);
  const overflow = (p: HTMLElement) => p.scrollWidth > p.clientWidth + 1;

  const fit = (st: PaneState) => {
    if (st.pane.hidden || !st.pane.offsetParent) return;
    // Bring everything back to its own place, then move groups from the right end until the tab fits.
    for (const g of st.moved) {
      const mark = st.marks.get(g);
      if (mark?.parentNode) mark.replaceWith(g);
      else st.pane.insertBefore(g, st.more);
    }
    st.moved = [];
    st.marks.clear();
    st.more.hidden = true;
    // Docked as a side bar (src/ui/ribbonDock.ts) the groups stack and wrap: nothing needs to move.
    if (st.pane.closest('.ribbon.rdock-v')) return;
    if (!overflow(st.pane)) return;
    st.more.hidden = false;
    // Pinned groups (data-rfit-pin, e.g. Clear chart) always stay on the tab.
    let gs = groupsOf(st).filter((g) => !g.dataset.rfitPin);
    while (overflow(st.pane) && gs.length > 1) {
      const g = gs[gs.length - 1];
      st.moved.unshift(g);
      gs = gs.slice(0, -1);
      const mark = document.createComment('rfit');
      g.replaceWith(mark);
      st.marks.set(g, mark);
    }
    st.menu.replaceChildren(...st.moved);
    st.btn.querySelector('span')!.textContent = '⋯';
    st.more.querySelector('.rcap')!.textContent = `More (${st.moved.length})`;
  };
  let busy = false;
  const observers: MutationObserver[] = [];
  const fitAll = () => {
    if (busy) return;
    busy = true;
    try {
      close();
      for (const st of states) fit(st);
    } finally {
      // Our own moves are not "groups added": drop those records so the fit does not re-trigger itself.
      for (const o of observers) o.takeRecords();
      busy = false;
    }
  };

  let t: ReturnType<typeof setTimeout> | undefined;
  const later = () => {
    clearTimeout(t);
    t = setTimeout(fitAll, 80);
  };
  window.addEventListener('resize', later);
  for (const st of states) {
    // Tab switch (hidden toggles) and groups added later by modules.
    const o = new MutationObserver(() => {
      if (!busy) later();
    });
    o.observe(st.pane, { attributes: true, attributeFilter: ['hidden'], childList: true });
    observers.push(o);
  }
  document.addEventListener('mousedown', (e) => {
    const tg = e.target as HTMLElement | null;
    if (!open || !tg) return;
    if (open.menu.contains(tg) || open.btn.contains(tg) || tg.closest('.rdd-menu, .ofsPop, .mps-pop, .mini-win')) return;
    close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
  });
  // Fonts / late layout: fit now and once more after the first paint.
  fitAll();
  requestAnimationFrame(() => later());
}
