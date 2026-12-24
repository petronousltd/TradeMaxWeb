/**
 * Movable chart panels. Any dashboard / rule-checker box drawn on the chart canvas asks `panelPos(key, x, y, w, h)`
 * for where to draw itself: it gets its default spot plus the user's drag offset, and the box is registered for this
 * frame so it can be grabbed. Drag a panel to move it; double-click it to put it back. Offsets persist per panel key
 * (localStorage `tm.panelOffsets`, CSS px). The chart calls `panelFrame` at the start of every render.
 */
const STORE = 'tm.panelOffsets';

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
}
const G = globalThis as unknown as { __tmPanels?: PanelState };
const fresh = !G.__tmPanels;
const ST: PanelState = (G.__tmPanels ??= { offsets: {}, frame: 0, bounds: { w: Infinity, h: Infinity }, rects: new Map() });
let offsets = ST.offsets;
if (fresh) try {
  const raw = JSON.parse(localStorage.getItem(STORE) || '{}');
  if (raw && typeof raw === 'object') for (const [k, v] of Object.entries(raw)) if (Array.isArray(v) && v.length === 2 && v.every(Number.isFinite)) offsets[k] = [v[0], v[1]];
} catch {
  /* corrupt storage: start with default positions */
}
ST.offsets = offsets;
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
      const over = !!panelAt(p.x, p.y);
      if (over) {
        canvas.style.cursor = 'move';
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
}
