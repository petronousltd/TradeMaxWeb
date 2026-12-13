import { describe, expect, it } from 'vitest';
import { adfTest, engleGranger, mackinnonCrit, mackinnonP } from '../src/quant/stats';

// Reference values from statsmodels 0.15 (adfuller / coint with autolag=None, mackinnonp, mackinnoncrit).
const Y = [10.0, 10.3, 9.98, 9.09, 8.77, 7.97, 8.33, 9.92, 9.44, 8.9, 9.56, 9.98, 10.09, 9.15, 9.24, 10.05, 8.7, 8.44, 6.77, 5.97, 4.73, 5.28, 4.72, 5.79, 6.58, 6.9, 4.85, 5.08, 5.77, 6.52, 5.51, 5.71, 5.37, 5.26, 7.03, 6.67, 7.14, 8.45, 8.1, 8.27, 8.64, 8.91, 7.85, 8.25, 9.87, 8.34, 9.45, 9.65, 9.06, 11.2, 11.79, 10.32, 10.34, 10.87, 10.55, 11.15, 10.91, 11.44, 12.66, 11.59];
const X = [20.2, 19.74, 19.87, 18.68, 18.1, 17.9, 18.8, 19.95, 18.62, 17.83, 18.48, 16.48, 16.02, 15.92, 17.18, 17.87, 17.54, 17.17, 16.92, 18.45, 18.02, 17.72, 18.07, 17.95, 17.75, 16.64, 16.63, 16.18, 17.35, 18.0, 17.98, 18.65, 18.31, 19.36, 19.35, 19.94, 18.64, 18.99, 17.3, 15.27, 14.96, 14.06, 14.23, 16.47, 15.64, 15.02, 15.22, 15.71, 15.54, 15.33, 16.04, 16.56, 15.52, 15.44, 15.48, 14.42, 14.68, 13.82, 14.8, 14.99];
const Z = [27.26, 26.9, 26.82, 24.56, 23.55, 22.65, 24.1, 26.87, 24.76, 23.3, 24.67, 22.41, 21.9, 21.02, 22.73, 24.27, 22.76, 22.07, 20.41, 21.76, 20.21, 20.26, 20.27, 20.97, 21.34, 20.15, 18.5, 18.1, 20.17, 21.62, 20.78, 21.81, 21.1, 22.38, 23.78, 24.26, 22.94, 24.45, 21.97, 19.47, 19.36, 18.41, 17.78, 21.01, 21.23, 19.2, 20.35, 21.14, 20.45, 21.89, 23.28, 22.78, 21.45, 21.77, 21.56, 20.67, 20.81, 20.12, 22.37, 21.76];

describe('audit: ADF / Engle-Granger vs statsmodels', () => {
  it('ADF t-stat, MacKinnon p-value and finite-sample critical values match adfuller(regression="c", maxlag=1)', () => {
    const r = adfTest(Y, 1);
    expect(r.nobs).toBe(58);
    expect(r.stat).toBeCloseTo(-1.1779663047882007, 9);
    expect(r.pApprox).toBeCloseTo(0.6830015183407648, 6); // the old piecewise interpolation gave 0.478 here
    expect(r.crit['1%']).toBeCloseTo(-3.548493559596539, 9);
    expect(r.crit['5%']).toBeCloseTo(-2.912836594776334, 9);
    expect(r.crit['10%']).toBeCloseTo(-2.594129155766944, 9);
  });

  it('mackinnonP matches statsmodels mackinnonp (constant, N = 1 and 2)', () => {
    const ref: Array<[number, number, number]> = [
      [-4.5, 0.0001966399003359905, 0.0012246688283669629],
      [-3.5, 0.007987094061496709, 0.032395388360173714],
      [-2.9, 0.04534799747216563, 0.1359286072025805],
      [-2.0, 0.28657309916843154, 0.5285780802451076],
      [-1.61, 0.4779756525941893, 0.7166506606477032],
      [-1.0, 0.7532643012005655, 0.902847226038779],
      [0.0, 0.958532086060056, 0.9859002580259643],
      [1.0, 0.9942659485477608, 1.0],
    ];
    for (const [s, p1, p2] of ref) {
      expect(Math.abs(mackinnonP(s, 1) - p1)).toBeLessThan(2e-7);
      expect(Math.abs(mackinnonP(s, 2) - p2)).toBeLessThan(2e-7);
    }
  });

  it('MacKinnon (2010) critical values incl. the 1/T³ term and the N = 2 1 % β2 = −33.527', () => {
    const ref: Array<[1 | 2, number, [number, number, number]]> = [
      [1, 25, [-3.7238633119999998, -2.98648896, -2.6328004]],
      [1, 60, [-3.5443688564814813, -2.9110731481481484, -2.5931902777777776]],
      [2, 25, [-4.3881592000000005, -3.5914507999999996, -3.21845]],
      [2, 119, [-3.990840331897465, -3.3879571944071745, -3.080282412965186]],
    ];
    for (const [N, T, [c1, c5, c10]] of ref) {
      const c = mackinnonCrit(T, N);
      expect(c['1%']).toBeCloseTo(c1, 10);
      expect(c['5%']).toBeCloseTo(c5, 10);
      expect(c['10%']).toBeCloseTo(c10, 10);
    }
  });

  it('Engle-Granger residual ADF has no constant, as statsmodels coint', () => {
    const r1 = engleGranger(Z, X, 1);
    expect(r1.adf.stat).toBeCloseTo(-2.279847802564131, 9);
    expect(r1.adf.pApprox).toBeCloseTo(0.38365047959736254, 6);
    expect(r1.adf.crit['5%']).toBeCloseTo(-3.44165109, 2); // coint uses T = n − 1, adfTest the regression's nobs
    const r0 = engleGranger(Z, X, 0);
    expect(r0.adf.stat).toBeCloseTo(-2.3992241095439972, 9);
    expect(r0.adf.pApprox).toBeCloseTo(0.32522255094509034, 6);
  });
});
