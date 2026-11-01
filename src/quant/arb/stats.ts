/**
 * Small numeric helpers shared by the Arb & Vol desk (pure, no I/O).
 */

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** Calendar year used for annualisation across the desk (crypto trades 24/7). */
export const YEAR_MS = 365 * DAY_MS;
export const HOURS_PER_YEAR = 365 * 24;

export function mean(xs: readonly number[]): number {
  if (!xs.length) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** Sample standard deviation (n − 1). NaN for fewer than two points. */
export function stdev(xs: readonly number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  let s = 0;
  for (const x of xs) s += (x - m) * (x - m);
  return Math.sqrt(s / (xs.length - 1));
}

/** Pearson correlation of two equal-length series; NaN when either is constant or too short. */
export function correlation(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 3) return NaN;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    sab += x * y;
    saa += x * x;
    sbb += y * y;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : NaN;
}

/** Lag-1 autocorrelation (persistence of a series). */
export function autocorr1(xs: readonly number[]): number {
  return xs.length < 4 ? NaN : correlation(xs.slice(0, -1), xs.slice(1));
}

/** Z-score of the last value against the whole series. */
export function zscore(xs: readonly number[]): number {
  const s = stdev(xs);
  return s > 0 ? (xs[xs.length - 1] - mean(xs)) / s : NaN;
}

/** Rolling z-scores (window `w`, uses the trailing window including the point). Leading points are NaN. */
export function rollingZ(xs: readonly number[], w: number): number[] {
  return xs.map((_, i) => (i + 1 < w ? NaN : zscore(xs.slice(i + 1 - w, i + 1))));
}

/** Linear interpolation of y at x over points sorted by x; clamps outside the range. */
export function interp(points: ReadonlyArray<readonly [number, number]>, x: number): number {
  if (!points.length) return NaN;
  if (x <= points[0][0]) return points[0][1];
  const last = points[points.length - 1];
  if (x >= last[0]) return last[1];
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i];
    if (x <= x1) {
      const [x0, y0] = points[i - 1];
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return last[1];
}

/** Deterministic PRNG (mulberry32) so simulations and tests are reproducible. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard normal draw via Box-Muller from a uniform source. */
export function gauss(u: () => number): number {
  const a = Math.max(1e-12, u());
  return Math.sqrt(-2 * Math.log(a)) * Math.cos(2 * Math.PI * u());
}

/** bps = fraction × 10 000. */
export const bps = (frac: number): number => frac * 1e4;
