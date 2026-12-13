import { describe, expect, it } from 'vitest';
import { pairStats, profileLevels, type MlBar } from '../src/stats/microlab';

describe('audit: microlab reference values', () => {
  it('pair cointegration uses the MacKinnon (2010) N = 2 5 % value for the sample size, not a fixed −3.37', () => {
    // statsmodels: adfuller(OLS spread, maxlag=0, regression="n") = −3.47931; mackinnoncrit(2, "c", 29)[5 %] = −3.55494.
    const A = [89.22, 86.88, 86.93, 87.36, 87.45, 89.06, 89.59, 90.33, 91.05, 89.95, 88.47, 87.18, 87.86, 88.21, 86.61, 86.58, 86.66, 83.5, 84.13, 84.38, 82.4, 82.26, 81.39, 81.83, 82.43, 78.95, 78.24, 79.57, 81.27, 81.59];
    const B = [49.45, 49.09, 48.71, 48.84, 48.72, 48.78, 49.2, 49.62, 49.86, 49.63, 49.26, 48.86, 48.69, 48.67, 48.19, 47.65, 47.8, 46.92, 46.84, 47.04, 46.58, 46.06, 45.71, 46.01, 45.95, 45.1, 44.91, 45.36, 45.81, 46.1];
    const p = pairStats(A, B, 120)!;
    expect(p.n).toBe(30);
    expect(p.adfT).toBeCloseTo(-3.4793099010979684, 9);
    expect(p.coint).toBe(false); // −3.479 is above the n = 30 critical value −3.555 (the old −3.37 said true)
  });

  it('value area of a uniform profile covers 3 of 4 rows (no phantom row above the high)', () => {
    const bars: MlBar[] = Array.from({ length: 10 }, (_, i) => ({ t: i, o: 2, h: 4, l: 0, c: 2, v: 10 }));
    const p = profileLevels(bars, 4)!;
    expect(p.vwap).toBeCloseTo(2, 12);
    expect(p.sd).toBeCloseTo(0, 12);
    expect(p.poc).toBeCloseTo(0.5, 12);
    expect(p.val).toBeCloseTo(0, 12);
    expect(p.vah).toBeCloseTo(3, 12); // 75 % ≥ 70 % after three rows; before the fix 1/5 of each bar sat in a row [4, 5) and VAH = 4
  });
});
