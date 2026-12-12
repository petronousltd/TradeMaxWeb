/**
 * Tape bubbles — one circle per individual trade on the tape (not volume summed per bar / second), sized by that
 * trade's size relative to the other trades in view and coloured by the aggressor (buyer lifting the offer = green,
 * seller hitting the bid = red). Large prints stand out instead of merely busy periods.
 *
 * Sizing: area ∝ size (radius ∝ √size), with the reference size = the `refPct` quantile of the visible trades so one
 * monster print does not shrink everything else to dots. Trades under `minRel` × median are hidden (filter noise);
 * trades ≥ `bigRel` × median are "large" (outlined and labelled).
 */
export interface BubbleStats {
  n: number;
  median: number;
  ref: number;
}

/** Median and reference quantile of trade sizes (copies, does not reorder the input). */
export function bubbleStats(sizes: readonly number[], refPct = 0.99): BubbleStats {
  const a = sizes.filter((x) => x > 0).sort((x, y) => x - y);
  if (!a.length) return { n: 0, median: 0, ref: 0 };
  const q = (p: number) => a[Math.min(a.length - 1, Math.max(0, Math.round(p * (a.length - 1))))];
  return { n: a.length, median: q(0.5), ref: Math.max(q(refPct), q(0.5)) };
}

/** Radius in px: min..max, area proportional to size up to the reference size (bigger prints cap at max). */
export function bubbleRadius(size: number, st: BubbleStats, minR = 2, maxR = 18): number {
  if (!(st.ref > 0) || !(size > 0)) return minR;
  const t = Math.min(1, Math.sqrt(size / st.ref));
  return minR + (maxR - minR) * t;
}
