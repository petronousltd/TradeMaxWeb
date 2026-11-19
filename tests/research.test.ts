import { describe, expect, it } from 'vitest';
import { gfvLeg, globalFxVol, GfvSeries, ols } from '../src/indicators/globalFxVol';
import { gkVariance, harVol, ridgeFit } from '../src/indicators/harVol';
import { factors151, hpFilter, run151, S151Bars } from '../src/indicators/strategies151';

const DAY = 86_400_000;
const T0 = Date.UTC(2018, 0, 1);

/** Deterministic pseudo-random in [−1, 1). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 31 - 1;
  };
}

describe('Global FX vol (CTVOL)', () => {
  it('maps pairs to the currency held vs USD', () => {
    expect(gfvLeg('frxEURUSD')).toEqual({ ccy: 'EUR', sign: 1 });
    expect(gfvLeg('USDJPY')).toEqual({ ccy: 'JPY', sign: -1 });
    expect(gfvLeg('frxEURGBP')).toBeUndefined();
  });

  it('OLS recovers a line', () => {
    const x = [1, 2, 3, 4, 5];
    const f = ols(x, x.map((v) => 2 + 3 * v));
    expect(f.a).toBeCloseTo(2, 9);
    expect(f.b).toBeCloseTo(3, 9);
  });

  it('σ is the mean |log return|; a volatility jump lands in the top quartile; betas sort', () => {
    const syms = ['frxEURUSD', 'frxGBPUSD', 'frxAUDUSD', 'frxUSDJPY', 'frxUSDCHF', 'frxNZDUSD', 'frxUSDCAD', 'frxEURGBP'];
    const days = 6 * 365;
    const shockMonth = 60; // a month with 4× moves
    const r = rng(7);
    const series: GfvSeries[] = syms.map((symbol, si) => {
      const t: number[] = [], c: number[] = [];
      let p = 1 + si * 0.1;
      for (let d = 0; d < days; d++) {
        const time = T0 + d * DAY;
        const m = (new Date(time).getUTCFullYear() - 2018) * 12 + new Date(time).getUTCMonth();
        const size = m === shockMonth ? 0.04 : 0.01;
        // Currency index si: exposure to the shock grows with si (beta spread).
        const dir = d % 2 ? 1 : -1;
        p *= Math.exp(dir * size + (m === shockMonth ? -0.002 * si : 0) + 0.0005 * r());
        t.push(time);
        c.push(p);
      }
      return { symbol, t, c };
    });
    const res = globalFxVol(series, { mode: 'diff' });
    const calm = res.periods[10];
    expect(calm.sigma).toBeGreaterThan(0.009);
    expect(calm.sigma).toBeLessThan(0.0115);
    expect(res.periods[shockMonth].quartile).toBe(4);
    expect(res.periods[shockMonth].sigma).toBeGreaterThan(3 * calm.sigma);
    // 7 USD legs get betas (the cross does not), sorted ascending, quintiles 1 … 5.
    expect(res.betas.length).toBe(7);
    for (let i = 1; i < res.betas.length; i++) expect(res.betas[i].beta).toBeGreaterThanOrEqual(res.betas[i - 1].beta);
    expect(new Set(res.betas.map((b) => b.quintile))).toEqual(new Set([1, 2, 3, 4, 5]));
    expect(res.sort.periodsPerYear).toBeGreaterThan(11);
    expect(res.sort.periodsPerYear).toBeLessThan(13);
  });
});

describe('HAR volatility forecast', () => {
  it('Garman–Klass variance', () => {
    expect(gkVariance(100, 101, 99, 100)).toBeCloseTo(0.5 * Math.log(101 / 99) ** 2, 12);
    expect(gkVariance(0, 1, 1, 1)).toBeNaN();
  });

  it('ridge fit recovers coefficients', () => {
    const X = Array.from({ length: 50 }, (_, i) => [1, i, (i * 7) % 11]);
    const y = X.map(([, a, b]) => 2 + 3 * a - 0.5 * b);
    const c = ridgeFit(X, y, 0);
    expect(c[0]).toBeCloseTo(2, 6);
    expect(c[1]).toBeCloseTo(3, 6);
    expect(c[2]).toBeCloseTo(-0.5, 6);
  });

  const regimeBars = (n: number, seed: number) => {
    const r = rng(seed);
    const d = { time: [] as number[], open: [] as number[], high: [] as number[], low: [] as number[], close: [] as number[] };
    let p = 100;
    for (let i = 0; i < n; i++) {
      const vol = Math.floor(i / 300) % 2 ? 0.004 : 0.001;
      const o = p;
      const c = o * Math.exp(vol * r());
      const h = Math.max(o, c) * (1 + vol * 0.5 * (1 + r()));
      const l = Math.min(o, c) * (1 - vol * 0.5 * (1 + r()));
      d.time.push(T0 + i * 1_800_000);
      d.open.push(o);
      d.high.push(h);
      d.low.push(l);
      d.close.push(c);
      p = c;
    }
    return d;
  };

  it('forecasts follow the volatility regime and use no future bars', () => {
    const d = regimeBars(2400, 3);
    const P = { lags: [1, 2, 12, 24, 48], horizon: 12, train: 800, retrain: 24 };
    const res = harVol(d, P);
    // Bars ~ 30 min → 17,520 bars per year.
    expect(res.barsPerYear).toBeCloseTo(17_520, -1);
    const hi = res.fc[1790], lo = res.fc[2090]; // late in a high-vol block / late in a low-vol block
    expect(Number.isFinite(hi) && Number.isFinite(lo)).toBe(true);
    expect(hi).toBeGreaterThan(2 * lo);
    // Changing bars after t must not change the forecast at t.
    const t = 1500;
    const d2 = { ...d, close: [...d.close], high: [...d.high], low: [...d.low], open: [...d.open] };
    for (let i = t + 1; i < d2.close.length; i++) {
      d2.high[i] *= 1.05;
      d2.low[i] *= 0.95;
    }
    const res2 = harVol(d2, P);
    expect(res2.fc[t]).toBeCloseTo(res.fc[t], 9);
    expect(res.signal.some((s) => s !== 0)).toBe(true);
  });
});

describe('151 Trading Strategies', () => {
  const bars = (closes: number[], start = T0, step = DAY): S151Bars => ({
    time: closes.map((_, i) => start + i * step),
    open: closes.map((c, i) => (i ? closes[i - 1] : c)),
    high: closes.map((c, i) => Math.max(c, i ? closes[i - 1] : c) + 0.5),
    low: closes.map((c, i) => Math.min(c, i ? closes[i - 1] : c) - 0.5),
    close: closes,
  });

  it('HP filter keeps a straight line and λ = 0 returns the data', () => {
    const y = Array.from({ length: 40 }, (_, i) => 3 + 0.5 * i);
    hpFilter(y, 1600).forEach((v, i) => expect(v).toBeCloseTo(y[i], 6));
    const z = [1, 5, 2, 8, 3];
    hpFilter(z, 0).forEach((v, i) => expect(v).toBeCloseTo(z[i], 9));
  });

  it('single moving average goes long in an up-trend and short in a down-trend', () => {
    const c = [...Array.from({ length: 80 }, (_, i) => 100 + i), ...Array.from({ length: 80 }, (_, i) => 179 - i * 1.5)];
    const res = run151('ma1', bars(c), { ma1: 20 });
    expect(res.pos[60]).toBe(1);
    expect(res.pos[150]).toBe(-1);
    expect(res.trades.filter((t) => !t.open).length).toBeGreaterThanOrEqual(1);
    expect(res.trades[0].side).toBe(1);
    expect(res.trades[0].ret).toBeGreaterThan(0);
    expect(res.lines[0].values.length).toBe(c.length);
  });

  it('two moving averages stop out and stay flat until the next cross', () => {
    // Long from bar 19 at 119; 115 at bar 31 is −3.4 % while the fast MA is still above the slow one.
    const c = [...Array.from({ length: 30 }, (_, i) => 100 + i), 121, 115, 116, 117];
    const res = run151('ma2', bars(c), { fast: 5, slow: 20, stopPct: 2 });
    expect(res.pos[19]).toBe(1);
    expect(res.pos[30]).toBe(1);
    expect(res.pos[31]).toBe(0);
    // Still fast > slow right after the stop, yet flat.
    expect(res.pos[32]).toBe(0);
  });

  it('IBS longs a close on the low and shorts a close on the high', () => {
    const d: S151Bars = { time: [T0, T0 + DAY], open: [10, 10], high: [11, 11], low: [9, 9], close: [9.1, 10.9] };
    const res = run151('ibs', d);
    expect(res.pos).toEqual([1, -1]);
  });

  it('pivot rule uses the previous day', () => {
    const H = 3_600_000;
    // Day 1: H 110, L 90, C 100 → pivot 100, R 110, S 90. Day 2 trades at 105 → long.
    const day1 = [95, 110, 90, 100];
    const day2 = [105, 106];
    const c = [...day1, ...day2];
    const d: S151Bars = {
      time: [...day1.map((_, i) => T0 + i * H), ...day2.map((_, i) => T0 + DAY + i * H)],
      open: c,
      high: c,
      low: c,
      close: c,
    };
    const res = run151('pivot', d);
    expect(res.lines.find((l) => l.id === 'pc')!.values[4]).toBeCloseTo(100, 9);
    expect(res.pos[4]).toBe(1);
    expect(res.pos[3]).toBe(0);
  });

  it('k-NN and channel rules run without look-ahead errors', () => {
    const r = rng(11);
    const c: number[] = [];
    let p = 100;
    for (let i = 0; i < 900; i++) c.push((p *= Math.exp(0.01 * r())));
    const knn = run151('knn', bars(c), { knnTrain: 300 });
    expect(knn.pos.some((x) => x !== 0)).toBe(true);
    const ch = run151('channel', bars(c));
    expect(ch.lines.length).toBe(2);
    expect(ch.pos.some((x) => x !== 0)).toBe(true);
  });

  it('factor scan ranks the strongest momentum into the top deciles', () => {
    const mk = (drift: number, seed: number) => {
      const r = rng(seed);
      const c: number[] = [];
      let p = 100;
      for (let i = 0; i < 300; i++) c.push((p *= Math.exp(drift + 0.002 * r())));
      return { ...bars(c), volume: c.map(() => 1000) };
    };
    const series = Array.from({ length: 10 }, (_, k) => ({ symbol: `S${k}`, bars: mk((k - 5) * 0.001, k + 1) }));
    const rows = factors151(series);
    expect(rows.length).toBe(10);
    const top = rows.find((x) => x.symbol === 'S9')!, bottom = rows.find((x) => x.symbol === 'S0')!;
    expect(top.mom).toBeGreaterThan(bottom.mom);
    expect(top.score).toBeGreaterThan(bottom.score);
    expect(new Set(rows.map((x) => x.decile)).size).toBe(10);
  });
});
