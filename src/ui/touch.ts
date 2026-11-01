import type { ChartView } from './chart';

/**
 * Touch gestures for the chart canvas, driving the same ChartView fields as the mouse handlers:
 *  - one finger, horizontal drag → pan (`offset`, bars back from the live edge; same direction as mouse drag)
 *  - two-finger pinch → zoom: a mostly-horizontal pinch scales bar width (`barW`, 3..240),
 *    a mostly-vertical pinch scales the price axis (`vZoom`, 0.2..40, disables autoFit)
 *  - double tap → back to the live edge, vZoom 1 (like dblclick)
 * While a drawing tool owns the pointer (`chart.toolActive`) touches are left alone.
 * `onChange` is called after every change (pass `() => (app.dirty = true)` so the chart redraws).
 * Returns a function that removes the listeners.
 */
export function attachTouch(canvas: HTMLCanvasElement, chart: ChartView, onChange: () => void = () => undefined): () => void {
  canvas.style.touchAction = 'none';
  let pan: { x: number; acc: number } | undefined;
  let pinch: { axis: 'x' | 'y'; span0: number; barW0: number; vZoom0: number } | undefined;
  let lastTap = { t: 0, x: 0, y: 0 };
  let moved = false;

  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

  const startPinch = (t: TouchList) => {
    const sx = Math.abs(t[0].clientX - t[1].clientX);
    const sy = Math.abs(t[0].clientY - t[1].clientY);
    const axis = sx >= sy ? 'x' : 'y';
    pinch = { axis, span0: Math.max(24, axis === 'x' ? sx : sy), barW0: chart.barW, vZoom0: chart.vZoom };
    pan = undefined;
  };

  const onStart = (e: TouchEvent) => {
    if (chart.toolActive) return;
    e.preventDefault();
    if (e.touches.length >= 2) startPinch(e.touches);
    else if (e.touches.length === 1) {
      pan = { x: e.touches[0].clientX, acc: 0 };
      moved = false;
    }
  };

  const onMove = (e: TouchEvent) => {
    if (chart.toolActive) return;
    e.preventDefault();
    if (pinch && e.touches.length >= 2) {
      const t = e.touches;
      const span = Math.max(1, pinch.axis === 'x' ? Math.abs(t[0].clientX - t[1].clientX) : Math.abs(t[0].clientY - t[1].clientY));
      const f = span / pinch.span0;
      if (pinch.axis === 'x') chart.barW = clamp(pinch.barW0 * f, 3, 240);
      else {
        chart.autoFit = false;
        chart.vZoom = clamp(pinch.vZoom0 * f, 0.2, 40);
      }
      moved = true;
      onChange();
      return;
    }
    if (pan && e.touches.length === 1) {
      const x = e.touches[0].clientX;
      pan.acc += x - pan.x;
      pan.x = x;
      const dBars = Math.trunc(pan.acc / chart.barW);
      if (Math.abs(pan.acc) > 6) moved = true;
      if (dBars !== 0) {
        chart.offset = Math.max(0, chart.offset + dBars);
        pan.acc -= dBars * chart.barW;
        onChange();
      }
    }
  };

  const onEnd = (e: TouchEvent) => {
    if (chart.toolActive) return;
    if (e.touches.length === 1) {
      // Pinch → one finger left: continue as a pan from here.
      pinch = undefined;
      pan = { x: e.touches[0].clientX, acc: 0 };
      return;
    }
    if (e.touches.length >= 2) {
      startPinch(e.touches);
      return;
    }
    const wasTap = !moved && !pinch && e.changedTouches.length === 1;
    pan = undefined;
    pinch = undefined;
    if (!wasTap) return;
    const c = e.changedTouches[0];
    const now = performance.now();
    if (now - lastTap.t < 300 && Math.hypot(c.clientX - lastTap.x, c.clientY - lastTap.y) < 30) {
      chart.offset = 0;
      chart.vZoom = 1;
      chart.autoFit = false;
      lastTap = { t: 0, x: 0, y: 0 };
      onChange();
    } else lastTap = { t: now, x: c.clientX, y: c.clientY };
  };

  const opts: AddEventListenerOptions = { passive: false };
  canvas.addEventListener('touchstart', onStart, opts);
  canvas.addEventListener('touchmove', onMove, opts);
  canvas.addEventListener('touchend', onEnd, opts);
  canvas.addEventListener('touchcancel', onEnd, opts);
  return () => {
    canvas.removeEventListener('touchstart', onStart);
    canvas.removeEventListener('touchmove', onMove);
    canvas.removeEventListener('touchend', onEnd);
    canvas.removeEventListener('touchcancel', onEnd);
  };
}

/**
 * Bottom-sheet behaviour for the sidebar on narrow screens (styles in mobile.css):
 * inserts a drag handle; tap the handle or any sidebar tab to open, tap the handle / drag down to close,
 * drag up/down to resize (height kept in --sheet-h). `onResize` lets canvases inside re-measure.
 * No-op styling-wise on desktop (mobile.css rules only apply under 900 px).
 */
export function attachBottomSheet(side: HTMLElement, onResize: () => void = () => undefined): () => void {
  const handle = document.createElement('div');
  handle.className = 'sheetHandle';
  handle.setAttribute('role', 'button');
  handle.setAttribute('aria-label', 'Show or hide the side panel');
  side.prepend(handle);

  const setOpen = (open: boolean) => {
    side.classList.toggle('sheetOpen', open);
    onResize();
  };
  let drag: { y: number; h: number; moved: boolean } | undefined;

  const onDown = (e: PointerEvent) => {
    handle.setPointerCapture(e.pointerId);
    drag = { y: e.clientY, h: side.getBoundingClientRect().height, moved: false };
  };
  const onMove = (e: PointerEvent) => {
    if (!drag) return;
    const dy = e.clientY - drag.y;
    if (Math.abs(dy) < 6 && !drag.moved) return;
    drag.moved = true;
    if (!side.classList.contains('sheetOpen')) side.classList.add('sheetOpen');
    side.classList.add('sheetDragging');
    const h = Math.min(window.innerHeight - 96, Math.max(120, drag.h - dy));
    document.documentElement.style.setProperty('--sheet-h', `${Math.round(h)}px`);
  };
  const onUp = (e: PointerEvent) => {
    if (!drag) return;
    const d = drag;
    drag = undefined;
    side.classList.remove('sheetDragging');
    if (!d.moved) return setOpen(!side.classList.contains('sheetOpen'));
    // Dragged well below the starting height → close (restore the default height for next time).
    if (d.h - (e.clientY - d.y) < 140) {
      document.documentElement.style.removeProperty('--sheet-h');
      setOpen(false);
    } else onResize();
  };
  const onTab = (e: Event) => {
    if ((e.target as HTMLElement).closest('.tab')) setOpen(true);
  };

  handle.addEventListener('pointerdown', onDown);
  handle.addEventListener('pointermove', onMove);
  handle.addEventListener('pointerup', onUp);
  handle.addEventListener('pointercancel', onUp);
  side.addEventListener('click', onTab);
  return () => {
    handle.remove();
    side.removeEventListener('click', onTab);
  };
}
