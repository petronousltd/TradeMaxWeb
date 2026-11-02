/**
 * Print Pro Loupe Frame maths (pure; used by src/ui/printProMount.ts).
 *
 * A frame is a time × price box on the chart: `t0` = start time of its first bar, `bars` = bar count, `hi` / `lo` =
 * price edges. The docked panel magnifies it: zoom = panel row height ÷ chart row height, which for a panel of fixed
 * body height equals panelBodyPx ÷ framePx, so `[` / `]` (×1.25 steps) resize the frame's price span about its centre.
 */

export interface LoupeFrame {
  t0: number;
  bars: number;
  hi: number;
  lo: number;
}

export const ZOOM_STEP = 1.25;
export const MIN_ZOOM = 1;
export const MAX_ZOOM = 40;

/** Index of the last bar whose start is ≤ ts (bars sorted by start), or −1. */
export function barAtOrBefore(starts: readonly number[], ts: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (starts[m] <= ts) {
      ans = m;
      lo = m + 1;
    } else hi = m - 1;
  }
  return ans;
}

/** Bar index range [i0, i1] the frame covers (clamped to the data), or undefined when it is off the data. */
export function frameRange(f: LoupeFrame, starts: readonly number[]): [number, number] | undefined {
  if (!starts.length) return undefined;
  let i0 = barAtOrBefore(starts, f.t0);
  if (i0 < 0) i0 = 0;
  const i1 = Math.min(starts.length - 1, i0 + Math.max(1, Math.round(f.bars)) - 1);
  return i0 <= i1 ? [i0, i1] : undefined;
}

/** Frame from a pixel rectangle on the chart (any corner order). */
export function frameFromRect(x0: number, y0: number, x1: number, y1: number, map: { xToTs(x: number): number; yToP(y: number): number }, starts: readonly number[], tf: number): LoupeFrame {
  const xa = Math.min(x0, x1);
  const xb = Math.max(x0, x1);
  const ia = Math.max(0, barAtOrBefore(starts, map.xToTs(xa)));
  const ib = Math.max(ia, barAtOrBefore(starts, map.xToTs(xb)));
  const pa = map.yToP(y0);
  const pb = map.yToP(y1);
  return { t0: starts[ia] ?? map.xToTs(xa) - (map.xToTs(xa) % tf), bars: ib - ia + 1, hi: Math.max(pa, pb), lo: Math.min(pa, pb) };
}

/** Zoom factor shown in the panel header: panel row height ÷ chart row height. */
export const zoomFactor = (panelRowPx: number, chartRowPx: number): number => (chartRowPx > 0 ? panelRowPx / chartRowPx : 1);

/** Next zoom after `[` (dir −1, out) or `]` (dir +1, in), clamped. */
export const stepZoom = (z: number, dir: 1 | -1): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, dir > 0 ? z * ZOOM_STEP : z / ZOOM_STEP));

/** Resizes the frame's price span so that the panel body (bodyPx) shows it at `zoom`, keeping its centre. */
export function frameForZoom(f: LoupeFrame, zoom: number, bodyPx: number, pricePerPx: number): LoupeFrame {
  const span = (bodyPx / Math.max(MIN_ZOOM, zoom)) * pricePerPx;
  const mid = (f.hi + f.lo) / 2;
  return { ...f, hi: mid + span / 2, lo: mid - span / 2 };
}

/** Follow mode: the frame keeps its size, its last bar becomes `target` (the live or cursor bar) and its price span
 *  re-centres on `price` when that price leaves the middle half of the frame. */
export function followFrame(f: LoupeFrame, starts: readonly number[], target: number, price: number): LoupeFrame {
  if (!starts.length) return f;
  const t = Math.min(starts.length - 1, Math.max(0, target));
  const n = Math.max(1, Math.round(f.bars));
  const i0 = Math.max(0, t - n + 1);
  const span = f.hi - f.lo;
  const q = span / 4;
  const inside = price >= f.lo + q && price <= f.hi - q;
  return { t0: starts[i0], bars: t - i0 + 1, hi: inside ? f.hi : price + span / 2, lo: inside ? f.lo : price - span / 2 };
}
