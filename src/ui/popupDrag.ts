/**
 * Move any popup anywhere: every floating panel, popover, dialog and dropdown menu in the app can be dragged by its
 * header (title row), or from anywhere inside it while holding Alt. One document-level handler, so popups built by
 * any module (and future ones) get it without their own code. Windows that already have their own drag (the mini
 * windows, webcam, replay bar, ribbon dock) keep theirs.
 */

/** Class names that mark a floating popup (…-pop, …-popup, …-menu, …-modal, …-dlg, …-dialog, …-float, …-overlay). */
const POPUP_CLASS = /(^|[\s_-])(pop|popup|popover|menu|modal|dlg|dialog|float|floating|flyout|tooltip-panel)($|\s)|[a-z]menu($|\s)/;
/** Containers that drag themselves, or are part of the fixed layout. */
const SKIP = '.mini-win, .ribbon, .ribbonTop, .side, .chartWrap > .cell, .rpl-bar, .wc-root, [data-tm-nodrag]';
/** What a press may start on without being a click target. */
const INTERACTIVE = 'button, a, input, select, textarea, option, label, summary, canvas, svg, video, [contenteditable], [contenteditable=""], [draggable="true"], [role="button"], [role="slider"], [role="tab"], .no-drag';
const HEADER = 'h1, h2, h3, h4, h5, h6, header, legend, [class*="head"], [class*="title"], [class*="hdr"], [class*="caption"]';
/** A press this close to a popup's top edge counts as its header even without a heading element. */
export const HEADER_ZONE_PX = 26;
/** How much of a popup must stay on screen. */
export const KEEP_VISIBLE_PX = 48;
const THRESHOLD_PX = 4;

export function isPopupClass(className: string): boolean {
  return POPUP_CLASS.test(className);
}

/** Keeps at least KEEP_VISIBLE_PX of the popup (and all of its top edge) inside the window. */
export function clampPos(x: number, y: number, w: number, h: number, vw: number, vh: number): { x: number; y: number } {
  const k = Math.min(KEEP_VISIBLE_PX, w, h);
  return {
    x: Math.round(Math.min(Math.max(x, k - w), vw - k)),
    y: Math.round(Math.min(Math.max(y, 0), vh - k)),
  };
}

function isPopup(el: HTMLElement): boolean {
  if (el.tagName === 'DIALOG') return (el as HTMLDialogElement).open;
  if (!isPopupClass(typeof el.className === 'string' ? el.className : '')) return false;
  const pos = getComputedStyle(el).position;
  if (pos !== 'fixed' && pos !== 'absolute') return false;
  // Full-window overlays (a backdrop holding a dialog) are not what the user means to move.
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 && !(r.width >= innerWidth * 0.95 && r.height >= innerHeight * 0.95);
}

function findPopup(start: Element | null): HTMLElement | undefined {
  for (let el = start as HTMLElement | null; el && el !== document.body; el = el.parentElement) {
    if (el.matches(SKIP)) return undefined;
    if (isPopup(el)) return el;
  }
  return undefined;
}

function onHeader(target: Element, pop: HTMLElement, clientY: number): boolean {
  const h = target.closest(HEADER);
  if (h && pop.contains(h)) return true;
  return clientY - pop.getBoundingClientRect().top <= HEADER_ZONE_PX;
}

let mounted = false;

export function mountPopupDrag(): void {
  if (mounted || typeof document === 'undefined') return;
  mounted = true;
  const st = document.createElement('style');
  st.textContent = `
dialog > :is(h1,h2,h3,h4,h5,header):first-child, [class*="-pop"] > :is(h3,h4,h5,header,[class*="head"],[class*="title"]):first-child, .rdd-menu > h5 { cursor: move; }
body.tm-popdrag, body.tm-popdrag * { cursor: grabbing !important; user-select: none !important; }
.tm-popdragging { transition: none !important; box-shadow: 0 30px 80px rgba(0,0,0,.6), inset 0 1px 0 rgba(255,255,255,.16) !important; }`;
  document.head.append(st);

  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !(e.target instanceof Element)) return;
    const target = e.target;
    const pop = findPopup(target);
    if (!pop) return;
    if (!e.altKey && (target.closest(INTERACTIVE) || !onHeader(target, pop, e.clientY))) return;
    const r0 = pop.getBoundingClientRect();
    const sx = e.clientX;
    const sy = e.clientY;
    let moving = false;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - sx;
      const dy = ev.clientY - sy;
      if (!moving) {
        if (Math.hypot(dx, dy) < THRESHOLD_PX) return;
        moving = true;
        // From here the popup is placed by the user: fixed to the window, at where it is on screen now.
        const s = pop.style;
        s.position = 'fixed';
        s.margin = '0';
        s.right = 'auto';
        s.bottom = 'auto';
        s.transform = 'none';
        s.left = `${r0.left}px`;
        s.top = `${r0.top}px`;
        s.width = `${r0.width}px`;
        pop.dataset.tmMoved = '1';
        pop.classList.add('tm-popdragging');
        document.body.classList.add('tm-popdrag');
      }
      ev.preventDefault();
      const p = clampPos(r0.left + dx, r0.top + dy, r0.width, r0.height, innerWidth, innerHeight);
      pop.style.left = `${p.x}px`;
      pop.style.top = `${p.y}px`;
    };
    const up = () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', up);
      removeEventListener('pointercancel', up);
      if (!moving) return;
      pop.classList.remove('tm-popdragging');
      document.body.classList.remove('tm-popdrag');
      // The drag is not a click on whatever is under the pointer.
      const swallow = (c: Event) => {
        c.stopPropagation();
        c.preventDefault();
      };
      addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => removeEventListener('click', swallow, { capture: true }), 0);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
    addEventListener('pointercancel', up);
  });

  // A moved popup stays on screen when the window shrinks.
  addEventListener('resize', () => {
    for (const el of document.querySelectorAll<HTMLElement>('[data-tm-moved="1"]')) {
      const r = el.getBoundingClientRect();
      if (!r.width) continue;
      const p = clampPos(r.left, r.top, r.width, r.height, innerWidth, innerHeight);
      el.style.left = `${p.x}px`;
      el.style.top = `${p.y}px`;
    }
  });
}
