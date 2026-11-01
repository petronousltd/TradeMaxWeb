/**
 * Max / min of a number array without spreading it into Math.max(...a) / Math.min(...a): spreading passes every
 * element as a function argument and throws "Maximum call stack size exceeded" past ~100k elements (long price
 * series, fine-row volume profiles). Empty input behaves like Math.max() / Math.min() (−Infinity / +Infinity).
 */
export function maxOf(a: ArrayLike<number>, floor = -Infinity): number {
  let m = floor;
  for (let i = 0; i < a.length; i++) if (a[i] > m) m = a[i];
  return m;
}

export function minOf(a: ArrayLike<number>, ceil = Infinity): number {
  let m = ceil;
  for (let i = 0; i < a.length; i++) if (a[i] < m) m = a[i];
  return m;
}
