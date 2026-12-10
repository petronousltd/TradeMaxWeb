/**
 * Ribbon dock — the ribbon moves like a side bar.
 *   - Drag the ⋮⋮ grip (left end of the tab row): released near a window edge it docks there (top / bottom: the
 *     usual band; left / right: a side bar with wrapped tabs and the groups stacked), elsewhere it floats as a
 *     window you can move and resize. A dashed preview shows where it will land; Esc cancels the drag.
 *   - Side bar: drag its inner edge to change the width. Floating: drag the grip to move, the corner to resize.
 *   - Tabs: drag a tab along the tab row to reorder them.
 *   - Groups: drag a group by its caption (the small name under it) to reorder it in the tab, or drop it on another
 *     tab's name to move it to that tab.
 *   - Right-click the grip (or the ⧉ button): dock top / left / right / bottom, float, auto-hide, reset.
 * Everything is remembered per browser (localStorage). Below 700 px wide the ribbon stays on top (the mobile layout).
 *
 * Usage (main.ts, after the modules that add ribbon groups and before mountRibbonFit): mountRibbonDock();
 */

export type RibbonSide = 'top' | 'bottom' | 'left' | 'right' | 'float';
export interface RibbonDockState {
  side: RibbonSide;
  /** Side-bar width (px). */
  w: number;
  /** Floating window position and size (px). */
  fx: number;
  fy: number;
  fw: number;
  fh: number;
  autoHide: boolean;
  /** Tab order (data-rtab ids). */
  tabs: string[];
  /** Group order per tab (group ids: "home tab|caption"). */
  groups: Record<string, string[]>;
  /** Groups moved to another tab: group id → tab id. */
  home: Record<string, string>;
}

const KEY = 'trademax.ribbonDock.v1';
const DEF: RibbonDockState = { side: 'top', w: 320, fx: 120, fy: 90, fw: 900, fh: 220, autoHide: false, tabs: [], groups: {}, home: {} };
const SIDES: RibbonSide[] = ['top', 'bottom', 'left', 'right', 'float'];
const SNAP = 70;

export function loadRibbonDock(): RibbonDockState {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<RibbonDockState>;
    const s: RibbonDockState = {
      ...DEF,
      ...raw,
      groups: { ...(raw.groups ?? {}) },
      home: { ...(raw.home ?? {}) },
      tabs: Array.isArray(raw.tabs) ? raw.tabs.filter((x) => typeof x === 'string') : [],
    };
    if (!SIDES.includes(s.side)) s.side = 'top';
    for (const k of ['w', 'fx', 'fy', 'fw', 'fh'] as const) if (!Number.isFinite(s[k])) s[k] = DEF[k];
    s.w = Math.max(220, Math.min(640, s.w));
    s.autoHide = !!s.autoHide;
    return s;
  } catch {
    return { ...DEF, tabs: [], groups: {}, home: {} };
  }
}

/** Where a drop at (x, y) lands: the window edge it is near, else floating. */
export function dockSideAt(x: number, y: number, W: number, H: number, snap = SNAP): RibbonSide {
  const d: Array<[RibbonSide, number]> = [
    ['left', x],
    ['right', W - x],
    ['top', y],
    ['bottom', H - y],
  ];
  d.sort((a, b) => a[1] - b[1]);
  return d[0][1] <= snap ? d[0][0] : 'float';
}

/** `items` reordered to follow `order`: known items fill their own slots in saved order, unknown ones stay put. */
export function applyOrder<T>(items: T[], idOf: (x: T) => string, order: readonly string[]): T[] {
  const pos = new Map(order.map((id, k) => [id, k] as const));
  const known = items.filter((x) => pos.has(idOf(x))).sort((a, b) => pos.get(idOf(a))! - pos.get(idOf(b))!);
  let k = 0;
  return items.map((x) => (pos.has(idOf(x)) ? known[k++] : x));
}

const STYLE = `
.rdock-grip{flex:none;cursor:grab;color:var(--muted,#a8957d);font-size:12px;letter-spacing:-2px;padding:2px 5px;border-radius:4px;line-height:1;touch-action:none;user-select:none}
.rdock-grip:hover{background:rgba(242,183,5,.15);color:var(--text,#eadfce)}
.rdock-btn{flex:none;background:transparent;border:0;color:var(--muted,#a8957d);cursor:pointer;padding:0 4px;font-size:13px}
.rdock-btn:hover{color:var(--text,#eadfce)}
body.rdock-dragging,body.rdock-dragging *{cursor:grabbing !important;user-select:none !important}
.rdock-ghost{position:fixed;z-index:3000;pointer-events:none;border:2px dashed var(--accent,#f2b705);background:rgba(242,183,5,.08);border-radius:6px;transition:all .08s}
.rdock-ghost b{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);font:600 12px system-ui;color:var(--accent,#f2b705);background:rgba(0,0,0,.6);padding:2px 8px;border-radius:10px;white-space:nowrap}
.rdock-menu{position:fixed;z-index:3001;min-width:190px;padding:4px;display:flex;flex-direction:column;background:var(--panel,#15100e);border:1px solid var(--border,#3a2a20);border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.5);font:12px system-ui}
.rdock-menu button{text-align:left;background:transparent;border:0;color:var(--text,#eadfce);padding:5px 8px;border-radius:4px;cursor:pointer}
.rdock-menu button:hover,.rdock-menu button.on{background:#2c1d14}
.rdock-menu hr{border:0;border-top:1px solid var(--border,#3a2a20);margin:3px 0}
.rtab.rdock-drag,.rgroup.rdock-drag{opacity:.4}
.rtab.rdock-before{box-shadow:inset 3px 0 0 var(--accent,#f2b705)}
.rtab.rdock-after{box-shadow:inset -3px 0 0 var(--accent,#f2b705)}
.rtab.rdock-into{outline:2px dashed var(--accent,#f2b705);outline-offset:-3px}
.rgroup.rdock-before{box-shadow:inset 3px 0 0 var(--accent,#f2b705)}
.rgroup.rdock-after{box-shadow:inset -3px 0 0 var(--accent,#f2b705)}
.rpane > .rgroup > .rcap{cursor:grab}
.rpane > .rgroup > .rcap:hover{color:var(--text,#eadfce)}
/* Bottom */
body.rdock-bottom{flex-direction:column-reverse}
body.rdock-bottom .ribbon{border-bottom:0;border-top:1px solid var(--border,#3a2a20)}
/* Side bar */
body.rdock-left{flex-direction:row}
body.rdock-right{flex-direction:row-reverse}
body.rdock-left .layout,body.rdock-right .layout{min-width:0;height:100%}
.ribbon.rdock-v{flex:0 0 var(--rdock-w,320px);width:var(--rdock-w,320px);height:100%;display:flex;flex-direction:column;min-height:0;border-bottom:0;position:relative}
body.rdock-left .ribbon.rdock-v{border-right:1px solid var(--border,#3a2a20)}
body.rdock-right .ribbon.rdock-v{border-left:1px solid var(--border,#3a2a20)}
.ribbon.rdock-v .ribbonTop{flex-wrap:wrap;height:auto;padding:4px 6px;gap:4px 6px}
.ribbon.rdock-v .ribbonTop .status{flex-basis:100%;max-width:none;margin-left:0}
.ribbon.rdock-v .rtabs{flex-wrap:wrap;height:auto;flex-basis:100%;gap:2px}
.ribbon.rdock-v .rtab{height:24px;padding:0 8px;border-radius:5px;border-bottom:0}
.ribbon.rdock-v .rtab.active{background:rgba(242,183,5,.16);box-shadow:inset 0 -2px 0 var(--accent,#f2b705)}
.ribbon.rdock-v .rbody{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden}
.ribbon.rdock-v .rpane{flex-direction:row;flex-wrap:wrap;align-content:flex-start;overflow:visible;padding:4px}
.ribbon.rdock-v .rgroup{flex:1 1 auto;max-width:100%;box-sizing:border-box;border-right:1px solid var(--border,#3a2a20);border-bottom:1px solid var(--border,#3a2a20);padding:6px 4px;min-height:0;gap:4px}
.ribbon.rdock-v .rrow{flex-wrap:wrap}
.rdock-resize{position:absolute;top:0;bottom:0;width:6px;cursor:ew-resize;z-index:6}
.rdock-resize:hover,.rdock-resize.on{background:rgba(242,183,5,.35)}
body.rdock-left .rdock-resize{right:-3px}
body.rdock-right .rdock-resize{left:-3px}
/* Floating */
.ribbon.rdock-float{position:fixed !important;z-index:900;display:flex;flex-direction:column;border:1px solid var(--border,#3a2a20);border-radius:8px;box-shadow:0 18px 48px rgba(0,0,0,.55);resize:both;overflow:hidden;min-width:320px;min-height:90px}
.ribbon.rdock-float.collapsed{height:auto !important;min-height:0;resize:horizontal}
.ribbon.rdock-float .ribbonTop{flex-wrap:wrap;height:auto;min-height:30px}
.ribbon.rdock-float .rtabs{flex-wrap:wrap;height:auto}
.ribbon.rdock-float .rtab{height:28px}
.ribbon.rdock-float .rbody{flex:1;min-height:0;overflow:auto}
.ribbon.rdock-float .rpane{flex-wrap:wrap;overflow:visible}
`;

const cssEscape = (s: string): string => {
  const esc = (globalThis as { CSS?: { escape?: (x: string) => string } }).CSS?.escape;
  return esc ? esc(s) : s.replace(/["\\]/g, '\\$&');
};

export function mountRibbonDock(): void {
  const ribbon = document.getElementById('ribbon');
  const top = ribbon?.querySelector<HTMLElement>('.ribbonTop');
  const nav = ribbon?.querySelector<HTMLElement>('nav.rtabs');
  if (!ribbon || !top || !nav || ribbon.dataset.rdock) return;
  ribbon.dataset.rdock = '1';
  if (!document.getElementById('rdock-style')) {
    const st = document.createElement('style');
    st.id = 'rdock-style';
    st.textContent = STYLE;
    document.head.append(st);
  }
  let S = loadRibbonDock();
  const save = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify(S));
    } catch {
      /* per-viewer convenience only */
    }
  };
  const narrow = () => window.innerWidth < 700;
  const relayout = () => requestAnimationFrame(() => window.dispatchEvent(new Event('resize')));

  // ── Grip, dock button, side-bar resize handle ──
  const grip = document.createElement('div');
  grip.className = 'rdock-grip';
  grip.title = 'Drag to move the ribbon: drop on a side to dock it (left / right = side bar), anywhere else to float · double-click to collapse · right-click for options';
  grip.textContent = '⋮⋮';
  top.prepend(grip);
  const btn = document.createElement('button');
  btn.className = 'rdock-btn';
  btn.title = 'Ribbon position: dock top / left / right / bottom, float, auto-hide, reset';
  btn.textContent = '⧉';
  const collapseBtn = document.getElementById('ribbonCollapse');
  if (collapseBtn) collapseBtn.before(btn);
  else top.append(btn);
  const handle = document.createElement('div');
  handle.className = 'rdock-resize';
  handle.title = 'Drag to change the side-bar width';

  let shown: RibbonSide = 'top';
  const apply = () => {
    const side: RibbonSide = narrow() ? 'top' : S.side;
    shown = side;
    const b = document.body.classList;
    for (const x of SIDES) b.toggle(`rdock-${x}`, x === side && x !== 'top');
    const v = side === 'left' || side === 'right';
    ribbon.classList.toggle('rdock-v', v);
    ribbon.classList.toggle('rdock-float', side === 'float');
    ribbon.style.setProperty('--rdock-w', `${S.w}px`);
    if (v) ribbon.append(handle);
    else handle.remove();
    if (side === 'float') {
      const W = window.innerWidth;
      const H = window.innerHeight;
      S.fw = Math.max(320, Math.min(W - 8, S.fw));
      S.fh = Math.max(90, Math.min(H - 8, S.fh));
      // Fully on screen.
      S.fx = Math.max(0, Math.min(W - S.fw, S.fx));
      S.fy = Math.max(0, Math.min(H - Math.min(S.fh, 120), S.fy));
      Object.assign(ribbon.style, { left: `${S.fx}px`, top: `${S.fy}px`, width: `${S.fw}px`, height: `${S.fh}px` });
    } else Object.assign(ribbon.style, { left: '', top: '', width: '', height: '' });
    const auto = S.autoHide && side !== 'float';
    ribbon.classList.toggle('rdock-autohide', auto);
    if (auto) ribbon.classList.add('collapsed');
    relayout();
  };

  const setSide = (side: RibbonSide, at?: { x: number; y: number }) => {
    S.side = side;
    if (side === 'float' && at) {
      S.fx = at.x - 20;
      S.fy = at.y - 12;
    }
    save();
    apply();
  };

  // ── Drag the grip ──
  const ghostRect = (side: RibbonSide, x: number, y: number): [number, number, number, number] => {
    const W = window.innerWidth;
    const H = window.innerHeight;
    const rh = Math.min(140, ribbon.offsetHeight || 110);
    switch (side) {
      case 'left':
        return [0, 0, S.w, H];
      case 'right':
        return [W - S.w, 0, S.w, H];
      case 'top':
        return [0, 0, W, rh];
      case 'bottom':
        return [0, H - rh, W, rh];
      default:
        return [x - 20, y - 12, Math.min(S.fw, W - 8), Math.min(S.fh, H - 8)];
    }
  };
  const LABEL: Record<RibbonSide, string> = { top: 'Dock on top', bottom: 'Dock at the bottom', left: 'Side bar on the left', right: 'Side bar on the right', float: 'Float here' };
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || narrow()) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    const y0 = e.clientY;
    let moved = false;
    let side: RibbonSide = S.side;
    let ghost: HTMLElement | undefined;
    // Floating: a plain drag moves the window; dragging it to an edge docks it.
    const fx0 = S.fx;
    const fy0 = S.fy;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return;
      if (!moved) {
        moved = true;
        document.body.classList.add('rdock-dragging');
        ghost = document.createElement('div');
        ghost.className = 'rdock-ghost';
        ghost.innerHTML = '<b></b>';
        document.body.append(ghost);
      }
      side = dockSideAt(ev.clientX, ev.clientY, window.innerWidth, window.innerHeight);
      if (S.side === 'float' && side === 'float') {
        S.fx = fx0 + ev.clientX - x0;
        S.fy = fy0 + ev.clientY - y0;
        Object.assign(ribbon.style, { left: `${S.fx}px`, top: `${S.fy}px` });
        ghost!.style.display = 'none';
        return;
      }
      const [l, t, w, h] = ghostRect(side, ev.clientX, ev.clientY);
      Object.assign(ghost!.style, { display: '', left: `${l}px`, top: `${t}px`, width: `${w}px`, height: `${h}px` });
      ghost!.querySelector('b')!.textContent = LABEL[side];
    };
    const end = (x: number, y: number, cancel: boolean) => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      grip.removeEventListener('pointercancel', up);
      window.removeEventListener('keydown', key, true);
      document.body.classList.remove('rdock-dragging');
      ghost?.remove();
      if (!moved) return;
      if (cancel) {
        S.fx = fx0;
        S.fy = fy0;
        apply();
        return;
      }
      if (S.side === 'float' && side === 'float') {
        save();
        apply();
      } else setSide(side, { x, y });
    };
    const up = (ev: PointerEvent) => end(ev.clientX, ev.clientY, false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.stopPropagation();
      end(0, 0, true);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
    grip.addEventListener('pointercancel', up);
    window.addEventListener('keydown', key, true);
  });
  grip.addEventListener('dblclick', () => collapseBtn?.click());

  // ── Side-bar width ──
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('on');
    const right = S.side === 'right';
    const move = (ev: PointerEvent) => {
      S.w = Math.max(220, Math.min(640, right ? window.innerWidth - ev.clientX : ev.clientX));
      ribbon.style.setProperty('--rdock-w', `${S.w}px`);
      relayout();
    };
    const up = () => {
      handle.classList.remove('on');
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      save();
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  });

  // ── Floating size (the CSS resize corner) ──
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => {
      if (shown !== 'float' || ribbon.classList.contains('collapsed')) return;
      const w = Math.round(ribbon.offsetWidth);
      const h = Math.round(ribbon.offsetHeight);
      if (w === S.fw && h === S.fh) return;
      S.fw = w;
      S.fh = h;
      save();
    }).observe(ribbon);
  }

  // ── Auto-hide: the band opens while the pointer is over the ribbon ──
  let hideT: ReturnType<typeof setTimeout> | undefined;
  ribbon.addEventListener('mouseenter', () => {
    if (!ribbon.classList.contains('rdock-autohide')) return;
    clearTimeout(hideT);
    if (ribbon.classList.contains('collapsed')) {
      ribbon.classList.remove('collapsed');
      relayout();
    }
  });
  ribbon.addEventListener('mouseleave', () => {
    if (!ribbon.classList.contains('rdock-autohide')) return;
    clearTimeout(hideT);
    hideT = setTimeout(() => {
      // Keep it open while one of its menus is open.
      if (document.querySelector('.rfit-menu:not([hidden]), .rdock-menu') || ribbon.matches(':hover')) return;
      ribbon.classList.add('collapsed');
      relayout();
    }, 450);
  });

  // ── Options menu ──
  const closeMenu = () => document.querySelector('.rdock-menu')?.remove();
  const openMenu = (x: number, y: number) => {
    closeMenu();
    const m = document.createElement('div');
    m.className = 'rdock-menu';
    const it = (act: string, label: string, on = false) => `<button data-act="${act}" class="${on ? 'on' : ''}">${label}</button>`;
    m.innerHTML =
      it('top', '▀ Dock on top', S.side === 'top') +
      it('left', '▌ Side bar left', S.side === 'left') +
      it('right', '▐ Side bar right', S.side === 'right') +
      it('bottom', '▄ Dock at the bottom', S.side === 'bottom') +
      it('float', '⧉ Float (move and resize)', S.side === 'float') +
      '<hr>' +
      it('autohide', `${S.autoHide ? '☑' : '☐'} Auto-hide (opens on hover)`) +
      it('collapse', '⌃ Collapse / expand (Ctrl+F1)') +
      '<hr>' +
      it('resetOrder', '↺ Reset tab and group order') +
      it('reset', '↺ Reset ribbon layout') +
      (narrow() ? '<hr><div style="padding:4px 8px;color:var(--muted)">The window is narrow: the ribbon stays on top.</div>' : '');
    document.body.append(m);
    m.style.left = `${Math.max(4, Math.min(window.innerWidth - m.offsetWidth - 4, x))}px`;
    m.style.top = `${Math.max(4, Math.min(window.innerHeight - m.offsetHeight - 4, y))}px`;
    m.addEventListener('click', (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>('[data-act]')?.dataset.act;
      if (!a) return;
      closeMenu();
      if ((SIDES as string[]).includes(a)) setSide(a as RibbonSide, a === 'float' ? { x: window.innerWidth / 2 - S.fw / 2 + 20, y: 90 } : undefined);
      else if (a === 'autohide') {
        S.autoHide = !S.autoHide;
        if (!S.autoHide) ribbon.classList.remove('collapsed');
        save();
        apply();
      } else if (a === 'collapse') collapseBtn?.click();
      else if (a === 'resetOrder' || a === 'reset') {
        S = a === 'reset' ? { ...DEF, tabs: [], groups: {}, home: {} } : { ...S, tabs: [], groups: {}, home: {} };
        save();
        location.reload();
      }
    });
  };
  grip.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openMenu(e.clientX, e.clientY);
  });
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (document.querySelector('.rdock-menu')) return closeMenu();
    const r = btn.getBoundingClientRect();
    openMenu(r.left, r.bottom + 4);
  });
  document.addEventListener('mousedown', (e) => {
    if (!(e.target as HTMLElement).closest?.('.rdock-menu, .rdock-btn')) closeMenu();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeMenu();
  });

  // ── Drag and drop: tabs reorder; a group dragged by its caption reorders, or moves to the tab it is dropped on ──
  const tabsNow = () => Array.from(nav.querySelectorAll<HTMLElement>(':scope > .rtab'));
  const paneOf = (id: string) => ribbon.querySelector<HTMLElement>(`.rpane[data-rpane="${cssEscape(id)}"]`);
  const capOf = (g: HTMLElement) => g.querySelector(':scope > .rcap')?.textContent?.trim() ?? '';
  /** A group's id: the tab it started on and its caption (#2 … when a tab has two of the same name). Set once. */
  const idOf = (g: HTMLElement) => {
    if (!g.dataset.rdockId) {
      const base = `${g.closest<HTMLElement>('.rpane')?.dataset.rpane ?? ''}|${capOf(g)}`;
      let id = base;
      for (let n = 2; ribbon.querySelector(`[data-rdock-id="${cssEscape(id)}"]`); n++) id = `${base}#${n}`;
      g.dataset.rdockId = id;
    }
    return g.dataset.rdockId;
  };
  const groupsIn = (pane: HTMLElement) => Array.from(pane.querySelectorAll<HTMLElement>(':scope > .rgroup')).filter((g) => !g.classList.contains('rfit-more') && capOf(g));
  const clearMarks = () => {
    for (const el of Array.from(ribbon.querySelectorAll('.rdock-before, .rdock-after, .rdock-into'))) el.classList.remove('rdock-before', 'rdock-after', 'rdock-into');
  };
  const saveTabs = () => {
    S.tabs = tabsNow().map((t) => t.dataset.rtab!);
    save();
  };
  const saveGroups = (pane: HTMLElement) => {
    S.groups[pane.dataset.rpane!] = groupsIn(pane).map(idOf);
    save();
  };
  let dragTab: HTMLElement | undefined;
  let dragGroup: HTMLElement | undefined;
  const isAfter = (el: HTMLElement, e: DragEvent, vert: boolean) => {
    const r = el.getBoundingClientRect();
    return vert ? e.clientY > r.top + r.height / 2 : e.clientX > r.left + r.width / 2;
  };

  nav.addEventListener('dragstart', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('.rtab');
    if (!t) return;
    dragTab = t;
    t.classList.add('rdock-drag');
    e.dataTransfer?.setData('text/plain', `tab:${t.dataset.rtab}`);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  nav.addEventListener('dragover', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('.rtab');
    if (!t || (!dragTab && !dragGroup)) return;
    e.preventDefault();
    clearMarks();
    if (dragGroup) {
      if (t.dataset.rtab !== dragGroup.closest<HTMLElement>('.rpane')?.dataset.rpane) t.classList.add('rdock-into');
      return;
    }
    if (t !== dragTab) t.classList.add(isAfter(t, e, false) ? 'rdock-after' : 'rdock-before');
  });
  nav.addEventListener('dragleave', (e) => {
    if (!nav.contains(e.relatedTarget as Node)) clearMarks();
  });
  nav.addEventListener('drop', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('.rtab');
    clearMarks();
    if (!t) return;
    e.preventDefault();
    if (dragGroup) {
      const to = paneOf(t.dataset.rtab!);
      const from = dragGroup.closest<HTMLElement>('.rpane');
      if (!to || !from || to === from) return;
      to.insertBefore(dragGroup, to.querySelector(':scope > .rfit-more'));
      S.home[idOf(dragGroup)] = to.dataset.rpane!;
      saveGroups(from);
      saveGroups(to);
      t.click();
      relayout();
      return;
    }
    if (!dragTab || t === dragTab) return;
    if (isAfter(t, e, false)) t.after(dragTab);
    else t.before(dragTab);
    saveTabs();
  });

  const rbody = ribbon.querySelector<HTMLElement>('.rbody') ?? ribbon;
  // A group becomes draggable only while its caption is held, so its buttons, inputs and selects work as usual.
  ribbon.addEventListener('pointerdown', (e) => {
    const cap = (e.target as HTMLElement).closest<HTMLElement>('.rpane > .rgroup > .rcap');
    const g = cap?.parentElement;
    if (g && !g.classList.contains('rfit-more')) g.draggable = true;
  });
  rbody.addEventListener('dragstart', (e) => {
    const g = (e.target as HTMLElement).closest<HTMLElement>('.rpane > .rgroup');
    if (!g || !g.draggable) return;
    dragGroup = g;
    g.classList.add('rdock-drag');
    e.dataTransfer?.setData('text/plain', `group:${idOf(g)}`);
    if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
  });
  const groupTarget = (e: DragEvent) => {
    const g = (e.target as HTMLElement).closest<HTMLElement>('.rpane > .rgroup');
    return g && dragGroup && g !== dragGroup && !g.classList.contains('rfit-more') && g.parentElement === dragGroup.parentElement ? g : undefined;
  };
  rbody.addEventListener('dragover', (e) => {
    const g = groupTarget(e);
    if (!g) return;
    e.preventDefault();
    clearMarks();
    g.classList.add(isAfter(g, e, false) ? 'rdock-after' : 'rdock-before');
  });
  rbody.addEventListener('drop', (e) => {
    const g = groupTarget(e);
    clearMarks();
    if (!g || !dragGroup) return;
    e.preventDefault();
    if (isAfter(g, e, false)) g.after(dragGroup);
    else g.before(dragGroup);
    saveGroups(g.parentElement as HTMLElement);
    relayout();
  });
  document.addEventListener('dragend', () => {
    dragTab?.classList.remove('rdock-drag');
    dragTab = undefined;
    if (dragGroup) {
      dragGroup.classList.remove('rdock-drag');
      dragGroup.draggable = false;
    }
    dragGroup = undefined;
    clearMarks();
  });
  document.addEventListener('pointerup', () => {
    // A caption pressed but not dragged: the group stops being draggable.
    if (!dragGroup) for (const g of Array.from(ribbon.querySelectorAll<HTMLElement>('.rgroup[draggable="true"]'))) g.draggable = false;
  });

  // ── Restore the saved order (groups that modules add later are placed when they arrive) ──
  const restore = () => {
    // Ids first, while every new group is still on the tab it was added to.
    for (const g of Array.from(ribbon.querySelectorAll<HTMLElement>('.rpane > .rgroup'))) if (capOf(g) && !g.classList.contains('rfit-more')) idOf(g);
    if (S.tabs.length) for (const t of applyOrder(tabsNow(), (x) => x.dataset.rtab!, S.tabs)) nav.append(t);
    for (const t of tabsNow()) t.draggable = true;
    for (const [gid, id] of Object.entries(S.home)) {
      const to = paneOf(id);
      if (!to) continue;
      const g = ribbon.querySelector<HTMLElement>(`.rpane > .rgroup[data-rdock-id="${cssEscape(gid)}"]`);
      if (g && g.parentElement !== to) to.insertBefore(g, to.querySelector(':scope > .rfit-more'));
    }
    for (const [id, order] of Object.entries(S.groups)) {
      const pane = paneOf(id);
      if (!pane || !order.length) continue;
      const gs = groupsIn(pane);
      const sorted = applyOrder(gs, idOf, order);
      if (sorted.every((g, k) => g === gs[k])) continue;
      const more = pane.querySelector(':scope > .rfit-more');
      for (const g of sorted) pane.insertBefore(g, more);
    }
  };
  restore();
  apply();
  let rt: ReturnType<typeof setTimeout> | undefined;
  new MutationObserver((recs) => {
    const added = recs.some((r) => Array.from(r.addedNodes).some((n) => n instanceof HTMLElement && (n.classList.contains('rgroup') || n.classList.contains('rtab'))));
    if (!added) return;
    clearTimeout(rt);
    rt = setTimeout(() => {
      if (!dragGroup && !dragTab) restore();
    }, 150);
  }).observe(ribbon, { childList: true, subtree: true });
  // Crossing the 700 px line switches between the saved side and the mobile top ribbon.
  window.addEventListener('resize', () => {
    if ((narrow() ? 'top' : S.side) !== shown) apply();
  });
}
