export interface Pivot {
  index: number;
  price: number;
  kind: 'high' | 'low';
}

/**
 * Fractal pivots: a high at i is a pivot if it is strictly higher than the `left` bars before it
 * and not exceeded by the `right` bars after it (and vice versa for lows).
 * A pivot is only confirmed `right` bars later — callers must not use it earlier (no repainting).
 */
export function findPivots(highs: number[], lows: number[], left: number, right = left): Pivot[] {
  const out: Pivot[] = [];
  for (let i = left; i + right < highs.length; i++) {
    if (isPivotHigh(highs, i, left, right)) out.push({ index: i, price: highs[i], kind: 'high' });
    if (isPivotLow(lows, i, left, right)) out.push({ index: i, price: lows[i], kind: 'low' });
  }
  return out;
}

export function isPivotHigh(h: number[], i: number, left: number, right: number): boolean {
  if (i - left < 0 || i + right >= h.length) return false;
  for (let j = i - left; j < i; j++) if (h[j] >= h[i]) return false;
  for (let j = i + 1; j <= i + right; j++) if (h[j] > h[i]) return false;
  return true;
}

export function isPivotLow(l: number[], i: number, left: number, right: number): boolean {
  if (i - left < 0 || i + right >= l.length) return false;
  for (let j = i - left; j < i; j++) if (l[j] <= l[i]) return false;
  for (let j = i + 1; j <= i + right; j++) if (l[j] < l[i]) return false;
  return true;
}
