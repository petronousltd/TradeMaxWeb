import { describe, expect, it } from 'vitest';
import { assetCurrencies, betaPost, corrP, eventStudy, fitDecay, forecastFor, kinematics, looLogit, measureReaction, parseCalendarCsv, parseNum, pearson, predictLogit, spearman, surprise, toNewsEvent, trainLogit, typeStats, wilson, type NBar } from '../src/analysis/newsImpact';

const M = 60_000;
const T0 = Date.UTC(2026, 10, 20, 11, 30);
const TS = T0 + 120 * M; // the release: 13:30 UTC

/** A quiet path (alternating ±step) before the release, then `after(k)` gives the close of minute k after it (× P0). */
function series(step: number, after: (k: number) => number, preBars = 120, postBars = 90, p = 100): NBar[] {
  const bars: NBar[] = [];
  let c = p;
  for (let i = 0; i < preBars; i++) {
    const o = c;
    c = o * Math.exp(i % 2 ? step : -step);
    bars.push({ t: T0 + i * M, o, h: Math.max(o, c), l: Math.min(o, c), c });
  }
  const p0 = c;
  for (let k = 0; k < postBars; k++) {
    const o = c;
    c = after(k + 1) * p0;
    bars.push({ t: TS + k * M, o, h: Math.max(o, c), l: Math.min(o, c), c });
  }
  return bars;
}

describe('news reaction measurement', () => {
  it('σ, P0, moves and z-scores are exact', () => {
    const step = 0.0002;
    const bars = series(step, (k) => Math.exp(0.001 * Math.min(k, 10)));
    const re = measureReaction(bars, TS, TS + 200 * M);
    expect(re.status).toBe('done');
    expect(re.p0).toBeCloseTo(bars[120].o, 12);
    expect(re.sigma!).toBeGreaterThan(step * 0.99);
    expect(re.sigma!).toBeLessThan(step * 1.02);
    expect(re.moves[5].ret).toBeCloseTo(0.005, 9);
    expect(re.moves[5].z).toBeCloseTo(0.005 / (re.sigma! * Math.sqrt(5)), 9);
    expect(re.moves[60].ret).toBeCloseTo(0.01, 9);
    expect(re.dir).toBe(1);
    expect(re.continued).toBe(true);
    expect(re.cls).toBe('continuation');
    expect(re.traps).toHaveLength(0);
  });

  it('spike-and-reverse: a bull trap', () => {
    // Up 1 % in 5 minutes, then down to 0.6 % below the release price.
    const bars = series(0.0002, (k) => (k <= 5 ? Math.exp(0.002 * k) : Math.exp(Math.max(-0.006, 0.01 - 0.003 * (k - 5)))));
    const re = measureReaction(bars, TS, TS + 200 * M);
    const t = re.traps.find((x) => x.kind === 'spike-reverse');
    expect(t).toBeDefined();
    expect(t!.side).toBe(1);
    expect(t!.pExt).toBeCloseTo(re.p0! * Math.exp(0.01), 6);
    expect(re.cls).toBe('trap');
  });

  it('fake breakout of the pre-news range and a two-sided stop run', () => {
    const fake = series(0.0002, (k) => (k === 1 ? Math.exp(0.003) : Math.exp(-0.0001)));
    expect(measureReaction(fake, TS, TS + 200 * M).traps.some((x) => x.kind === 'fake-break' && x.side === 1)).toBe(true);
    const whip = series(0.0002, (k) => (k === 2 ? Math.exp(0.006) : k === 4 ? Math.exp(-0.006) : 1));
    expect(measureReaction(whip, TS, TS + 200 * M).traps.some((x) => x.kind === 'whipsaw')).toBe(true);
  });

  it('on a pure random walk (no news effect), traps are rare: the thresholds are calibrated against noise', () => {
    let seed = 7;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
    let traps = 0;
    const N = 300;
    for (let n = 0; n < N; n++) {
      const bars: NBar[] = [];
      let c = 100;
      for (let i = 0; i < 210; i++) {
        const o = c;
        c = o * Math.exp(0.0002 * gauss());
        bars.push({ t: T0 + i * M, o, h: Math.max(o, c) * Math.exp(0.00005 * rnd()), l: Math.min(o, c) * Math.exp(-0.00005 * rnd()), c });
      }
      if (measureReaction(bars, TS, TS + 200 * M).traps.length) traps++;
    }
    expect(traps / N).toBeLessThan(0.08);
  });

  it('upcoming, live and no-data states', () => {
    const bars = series(0.0002, () => 1);
    expect(measureReaction(bars, TS, TS - M).status).toBe('upcoming');
    expect(measureReaction(bars, TS, TS + 20 * M).status).toBe('live');
    expect(measureReaction(bars.slice(0, 60), TS, TS + 200 * M).status).toBe('nodata');
  });

  it('volatility decay half-life is recovered from an exponential burst', () => {
    // |returns| = σ·√(π/2)·(1 + A·e^(−t/τ)) with τ = 10 → half-life = 10·ln 2 ≈ 6.93 minutes.
    const sigma = 0.0002;
    const bars: NBar[] = [];
    let c = 100;
    for (let k = 0; k < 80; k++) {
      const mag = sigma * Math.sqrt(2 / Math.PI) * (1 + 8 * Math.exp(-k / 10));
      const o = c;
      c = o * Math.exp(k % 2 ? mag : -mag);
      bars.push({ t: TS + k * M, o, h: Math.max(o, c), l: Math.min(o, c), c });
    }
    const d = fitDecay(bars, 0, sigma, 60);
    expect(d).toBeDefined();
    expect(d!.halfLife).toBeGreaterThan(5.5);
    expect(d!.halfLife).toBeLessThan(8.5);
  });
});

describe('statistics, parsing and prediction', () => {
  it('Wilson and Beta intervals', () => {
    const [lo, hi] = wilson(5, 10);
    expect(lo).toBeCloseTo(0.2366, 3);
    expect(hi).toBeCloseTo(0.7634, 3);
    const b = betaPost(3, 10);
    expect(b.mean).toBeCloseTo(4 / 12, 9);
    expect(b.lo).toBeLessThan(b.mean);
  });

  it('numbers, surprise direction and asset currencies', () => {
    expect(parseNum('215K')).toBe(215_000);
    expect(parseNum('-0.3%')).toBe(-0.3);
    expect(parseNum('1.2B')).toBe(1.2e9);
    expect(surprise(toNewsEvent({ ts: 0, title: 'CPI m/m', currency: 'USD', impact: 'High', forecast: '0.3%', previous: '', actual: '0.5%' }))!.sign).toBe(1);
    expect(surprise(toNewsEvent({ ts: 0, title: 'Unemployment Rate', currency: 'USD', impact: 'High', forecast: '4.1%', previous: '', actual: '4.3%' }))!.sign).toBe(-1);
    expect(assetCurrencies('frxEURUSD')).toEqual([
      { cur: 'EUR', sign: 1 },
      { cur: 'USD', sign: -1 },
    ]);
    expect(assetCurrencies('XAUUSD')).toEqual([{ cur: 'USD', sign: -1 }]);
    expect(assetCurrencies('tBTCUSD')).toEqual([{ cur: 'USD', sign: -1 }]);
    expect(assetCurrencies('R_100')).toEqual([]);
  });

  it('CSV import with actual values', () => {
    const ev = parseCalendarCsv('Date,Time,Currency,Impact,Event,Actual,Forecast,Previous\n2026-11-20,13:30,USD,High,CPI m/m,0.4%,0.3%,0.2%\n2026-11-21,"09:00",EUR,Medium,"PMI, flash",50.1,49.8,49.5');
    expect(ev).toHaveLength(2);
    expect(ev[0].ts).toBe(Date.UTC(2026, 10, 20, 13, 30));
    expect(ev[0].actual).toBe('0.4%');
    expect(ev[1].title).toBe('PMI, flash');
    expect(ev[1].impact).toBe('Medium');
  });

  it('type statistics and forecasts use only earlier, finished releases', () => {
    const mk = (ts: number, trap: boolean) => ({
      ev: toNewsEvent({ ts, title: 'CPI m/m (Oct)', currency: 'USD', impact: 'High' as const, forecast: '', previous: '' }),
      re: {
        status: 'done' as const,
        moves: { 15: { ret: 0.002, pts: 2, z: 3 } },
        dir: 1 as const,
        continued: !trap,
        traps: trap ? [{ kind: 'spike-reverse' as const, side: 1 as const, tExt: 0, pExt: 0, tConf: 0, pConf: 0, score: 80, text: '' }] : [],
        trapScore: trap ? 80 : 0,
        cls: trap ? ('trap' as const) : ('continuation' as const),
      },
    });
    const hist = [mk(1, true), mk(2, false), mk(3, true), mk(4, false)];
    const st = typeStats(hist);
    expect(st[0].key).toBe('USD CPI m/m');
    expect(st[0].trapRate).toBe(0.5);
    const next = toNewsEvent({ ts: 10, title: 'CPI m/m (Nov)', currency: 'USD', impact: 'High', forecast: '', previous: '' });
    const fc = forecastFor(next, hist, 0.0002, 100);
    expect(fc.basis).toBe('type');
    expect(fc.n).toBe(4);
    expect(fc.absZ15).toBe(3);
    expect(fc.band15).toBeCloseTo(100 * (Math.exp(3 * 0.0002 * Math.sqrt(15)) - 1), 9);
    expect(fc.pTrap.mean).toBeCloseTo(3 / 6, 9);
    expect(forecastFor({ ...next, ts: 2.5 }, hist, 0.0002, 100).n).toBeLessThan(4);
  });
});

describe('event study, calculus, correlation and the neural model', () => {
  it('pearson / spearman and the correlation p-value', () => {
    expect(pearson([1, 2, 3, 4], [2, 4, 6, 8])).toBeCloseTo(1, 12);
    expect(pearson([1, 2, 3, 4], [8, 6, 4, 2])).toBeCloseTo(-1, 12);
    expect(spearman([1, 2, 3, 4, 5], [1, 4, 9, 16, 25])).toBeCloseTo(1, 12);
    expect(corrP(0.9, 30)).toBeLessThan(0.001);
    expect(corrP(0.05, 30)).toBeGreaterThan(0.5);
  });

  it('kinematics: the velocity and acceleration of a quadratic path are recovered', () => {
    const s = 0.001;
    const y = (t: number) => 2 * t - 0.1 * t * t;
    const bars: NBar[] = Array.from({ length: 20 }, (_, k) => {
      const c = 100 * Math.exp(y(k + 1) * s);
      const o = k ? 100 * Math.exp(y(k) * s) : 100;
      return { t: TS + k * M, o, h: Math.max(o, c), l: Math.min(o, c), c };
    });
    const k = kinematics(bars, TS, s, 15)!;
    expect(k.v0).toBeCloseTo(2, 6);
    expect(k.acc).toBeCloseTo(-0.2, 6);
    expect(k.fading).toBe(true);
  });

  it('event study: a release far bigger than the same minute on quiet days is significant', () => {
    const D = 86_400_000;
    const bars: NBar[] = [];
    for (let d = 25; d >= 0; d--) {
      let c = 100;
      for (let k = -5; k < 30; k++) {
        const o = c;
        const step = d === 0 && k >= 0 && k < 5 ? 0.001 : (k % 2 ? 1 : -1) * 0.0001 * ((d % 3) + 1);
        c = o * Math.exp(step);
        bars.push({ t: TS - d * D + k * M, o, h: Math.max(o, c), l: Math.min(o, c), c });
      }
    }
    const es = eventStudy(bars, TS, 15, [TS], 20)!;
    expect(es).toBeDefined();
    expect(es.controls.length).toBe(20);
    expect(es.pValue).toBeCloseTo(1 / 21, 9);
    expect(es.abnormal).toBeGreaterThan(0);
    expect(es.varShare).toBeGreaterThan(0.9);
  });

  it('the logistic neuron learns a separable rule and beats the base rate out of sample', () => {
    const X: number[][] = [];
    const y: number[] = [];
    for (let i = 0; i < 40; i++) {
      const x = (i % 10) - 4.5;
      X.push([x, (i * 7) % 5]);
      y.push(x > 0 ? 1 : 0);
    }
    const m = trainLogit(X, y);
    expect(predictLogit(m, [4, 2])).toBeGreaterThan(0.8);
    expect(predictLogit(m, [-4, 2])).toBeLessThan(0.2);
    const loo = looLogit(X, y);
    expect(loo.acc).toBeGreaterThan(loo.base);
    expect(loo.brier).toBeLessThan(loo.brierBase);
  });
});
