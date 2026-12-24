/**
 * Movable chart panels. Any dashboard / rule-checker box drawn on the chart canvas asks `panelPos(key, x, y, w, h)`
 * for where to draw itself: it gets its default spot plus the user's drag offset, and the box is registered for this
 * frame so it can be grabbed. Drag a panel to move it; double-click it to put it back. Offsets persist per panel key
 * (localStorage `tm.panelOffsets`, CSS px). The chart calls `panelFrame` at the start of every render.
 * Hover a panel for its ✕ to close it; the ribbon's "Panels" button hides all of them or brings every one back
 * (localStorage `tm.panelHidden`). A hidden panel is drawn off-screen and not registered, so nothing else changes.
 */
const STORE = 'tm.panelOffsets';
const HIDDEN = 'tm.panelHidden';
const X_SIZE = 14;

interface Rect {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
  frame: number;
}

// State lives on globalThis so a second copy of this module (dev hot reload) shares the same panels and offsets.
interface PanelState {
  offsets: Record<string, [number, number]>;
  frame: number;
  bounds: { w: number; h: number };
  rects: Map<string, Rect>;
  closed: Set<string>;
  hideAll: boolean;
  hover?: string;
  listeners: Set<() => void>;
}
const G = globalThis as unknown as { __tmPanels?: PanelState };
const fresh = !G.__tmPanels;
const ST: PanelState = (G.__tmPanels ??= { offsets: {}, frame: 0, bounds: { w: Infinity, h: Infinity }, rects: new Map(), closed: new Set(), hideAll: false, listeners: new Set() });
let offsets = ST.offsets;
if (fresh) try {
  const raw = JSON.parse(localStorage.getItem(STORE) || '{}');
  if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) if (Array.isArray(v) && v.length === 2 && v.every(Number.isFinite)) offsets[k] = [v[0], v[1]];
} catch {
  /* corrupt storage: start with default positions */
}
if (fresh) try {
  const h = JSON.parse(localStorage.getItem(HIDDEN) || '{}');
  if (Array.isArray(h?.closed)) for (const k of h.closed) if (typeof k === 'string') ST.closed.add(k);
  ST.hideAll = h?.all === true;
} catch {
  /* corrupt storage: every panel shown */
}
ST.offsets = offsets;
const saveHidden = () => {
  try {
    localStorage.setItem(HIDDEN, JSON.stringify({ all: ST.hideAll, closed: [...ST.closed] }));
  } catch {
    /* storage blocked: lasts for this session */
  }
  for (const fn of ST.listeners) fn();
};
const save = () => {
  try {
    localStorage.setItem(STORE, JSON.stringify(offsets));
  } catch {
    /* storage full / blocked: positions last for this session only */
  }
};

const rects = ST.rects;

/** Start of a chart render: panels registered before this are no longer on screen. */
export function panelFrame(w: number, h: number): void {
  ST.frame++;
  ST.bounds = { w, h };
}

/**
 * Where to draw panel `key` whose default top-left is (x, y) and size w × h. Always keeps at least 40 px of it on the
 * chart, so a panel can never be lost off-screen. Later calls in a frame are on top (and grabbed first).
 */
export function panelPos(key: string, x: number, y: number, w: number, h: number): { x: number; y: number } {
  if (ST.hideAll || ST.closed.has(key)) return { x: -1e5, y: -1e5 };
  const o = offsets[key];
  let nx = x + (o?.[0] ?? 0);
  let ny = y + (o?.[1] ?? 0);
  const { w: bw, h: bh } = ST.bounds;
  if (Number.isFinite(bw)) nx = Math.max(40 - w, Math.min(bw - 40, nx));
  if (Number.isFinite(bh)) ny = Math.max(0, Math.min(bh - 20, ny));
  rects.delete(key);
  rects.set(key, { key, x: nx, y: ny, w, h, frame: ST.frame });
  return { x: nx, y: ny };
}

/** The panel under (x, y) in this frame, topmost first. */
export function panelAt(x: number, y: number): string | undefined {
  const list = [...rects.values()];
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (r.frame === ST.frame && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r.key;
  }
  return undefined;
}

export function resetPanel(key: string): void {
  delete offsets[key];
  save();
}

/** The ✕ of a panel (top-right corner). */
function closeBox(r: Rect): { x: number; y: number; s: number } {
  return { x: r.x + r.w - X_SIZE - 3, y: r.y + 3, s: X_SIZE };
}
function onClose(r: Rect, x: number, y: number): boolean {
  const b = closeBox(r);
  return x >= b.x && x <= b.x + b.s && y >= b.y && y <= b.y + b.s;
}

/** Drawn last by the chart: the ✕ on the panel under the mouse. */
export function panelDecorate(g: CanvasRenderingContext2D): void {
  const r = ST.hover ? rects.get(ST.hover) : undefined;
  if (!r || r.frame !== ST.frame) return;
  const b = closeBox(r);
  g.save();
  g.fillStyle = 'rgba(239,83,80,0.9)';
  g.beginPath();
  g.roundRect?.(b.x, b.y, b.s, b.s, 3);
  g.fill();
  g.strokeStyle = '#fff';
  g.lineWidth = 1.6;
  g.beginPath();
  g.moveTo(b.x + 4, b.y + 4);
  g.lineTo(b.x + b.s - 4, b.y + b.s - 4);
  g.moveTo(b.x + b.s - 4, b.y + 4);
  g.lineTo(b.x + 4, b.y + b.s - 4);
  g.stroke();
  g.restore();
}

export function closePanel(key: string): void {
  ST.closed.add(key);
  if (ST.hover === key) ST.hover = undefined;
  saveHidden();
}
/** Hide every panel (true) or show every panel again, including ones closed one by one (false). */
export function setAllPanelsHidden(on: boolean): void {
  ST.hideAll = on;
  if (!on) ST.closed.clear();
  ST.hover = undefined;
  saveHidden();
}
export function panelsHidden(): { all: boolean; closed: number } {
  return { all: ST.hideAll, closed: ST.closed.size };
}

/** For tests. */
export function _panelState(): { offsets: Record<string, [number, number]>; frame: number } {
  return { offsets, frame: ST.frame };
}

/** Grab / move / reset panels on the chart canvas. Runs before the chart's own pan and click handlers. */
export function mountPanelDrag(canvas: HTMLCanvasElement, redraw: () => void): void {
  let drag: { key: string; sx: number; sy: number; ox: number; oy: number; id: number } | undefined;
  let hoverCursor = false;
  const local = (e: PointerEvent | MouseEvent) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const swallow = (e: Event) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  window.addEventListener(
    'pointerdown',
    (e) => {
      if (e.target !== canvas || e.button !== 0) return;
      const p = local(e);
      const key = panelAt(p.x, p.y);
      if (!key) return;
      const rr = rects.get(key);
      if (rr && onClose(rr, p.x, p.y)) {
        closePanel(key);
        canvas.style.cursor = '';
        redraw();
        swallow(e);
        return;
      }
      const o = offsets[key] ?? [0, 0];
      drag = { key, sx: p.x, sy: p.y, ox: o[0], oy: o[1], id: e.pointerId };
      try {
        canvas.setPointerCapture(e.pointerId);
      } catch {
        /* capture unsupported */
      }
      canvas.style.cursor = 'grabbing';
      swallow(e);
    },
    true,
  );
  window.addEventListener(
    'pointermove',
    (e) => {
      if (drag) {
        if (e.pointerId !== drag.id) return;
        const p = local(e);
        offsets[drag.key] = [drag.ox + p.x - drag.sx, drag.oy + p.y - drag.sy];
        redraw();
        swallow(e);
        return;
      }
      if (e.target !== canvas) return;
      const p = local(e);
      const key = panelAt(p.x, p.y);
      const over = !!key;
      if (key !== ST.hover) {
        ST.hover = key;
        redraw();
      }
      if (over) {
        const rr = rects.get(key);
        canvas.style.cursor = rr && onClose(rr, p.x, p.y) ? 'pointer' : 'move';
        hoverCursor = true;
        e.stopImmediatePropagation(); // no crosshair / hover tooltips through a panel
      } else if (hoverCursor) {
        canvas.style.cursor = '';
        hoverCursor = false;
      }
    },
    true,
  );
  const end = (e: PointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = undefined;
    save();
    canvas.style.cursor = 'move';
    swallow(e);
  };
  canvas.addEventListener('pointerleave', () => {
    if (ST.hover) {
      ST.hover = undefined;
      redraw();
    }
  });
  window.addEventListener('pointerup', end, true);
  window.addEventListener('pointercancel', end, true);
  // The chart pans on mousedown / mouseup / click: a press on a panel must not reach those either.
  for (const ev of ['mousedown', 'click', 'dblclick', 'wheel'] as const)
    window.addEventListener(
      ev,
      (e) => {
        if (e.target !== canvas) return;
        const p = local(e as MouseEvent);
        const key = panelAt(p.x, p.y);
        if (!key) return;
        if (ev === 'wheel') return; // zooming over a panel stays allowed
        if (ev === 'dblclick') {
          resetPanel(key);
          redraw();
        }
        swallow(e);
      },
      { capture: true, passive: false },
    );
  // Ribbon button: hide every panel / show them all again. The ribbon group it sits in is built later in start-up.
  let tries = 0;
  const addButton = () => {
    const anchor = document.getElementById('hideOverlays');
    if (!anchor) {
      if (tries++ < 40) setTimeout(addButton, 250);
      return;
    }
    if (document.getElementById('panelsToggle')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'panelsToggle';
    btn.className = 'rbig';
    btn.title = 'Rule checkers, dashboards and performance panels on the chart: hide them all, or show every one again (also ones closed with their ✕). Hover a panel for its ✕ to close just that one.';
    const paint = () => {
      const s = panelsHidden();
      btn.innerHTML = `<span>▤</span>${s.all ? 'Panels hidden' : s.closed ? `Panels (${s.closed} closed)` : 'Panels on'}`;
      btn.classList.toggle('active', !s.all && !s.closed);
    };
    btn.addEventListener('click', () => {
      const s = panelsHidden();
      setAllPanelsHidden(!(s.all || s.closed > 0));
      redraw();
    });
    ST.listeners.add(paint);
    anchor.after(btn);
    paint();
  };
  addButton();
}
