import { describe, expect, it } from 'vitest';
import { DAY, HOUR, TF_MONTH, TF_WEEK } from '../src/core/timeframes';
import { AMD_DEFAULTS, amdCandles, amdEnd, type AmdParams, amdProblem, amdSlot, cisdLevel, displacements, equalLevels, keyOpens, projection, runAmdModel } from '../src/indicators/amdModel';
import type { Bar } from '../src/indicators/barTools';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { AMD_GROUPS, AMD_UI, amdEqualText, amdFlipText, amdFormedText, amdTail, cisdOf, timeLeft, withLive } from '../src/ui/amdModelMount';
import { loadTool, tradeText } from '../src/ui/chartTool';

const U = Date.UTC, f = (v: number) => v.toFixed(2);
/** Hourly bars from `t` through these closes; wicks of 0.5. */
const path = (t: number, c: number[], from = c[0]): Bar[] => c.map((x, i) => {
  const o = i ? c[i - 1] : from;
  return { t: t + i * HOUR, o, h: Math.max(o, x) + 0.5, l: Math.min(o, x) - 0.5, c: x, v: 1 };
});
const D0 = U(2026, 1, 16);
/** A day between 95 and 105, then one that opens at 100, goes to 103, sweeps 95 down to 90 and closes at 110. */
const day1 = [100, 101, 102, 103, 104.5, 104, 103, 102, 101, 100, 99, 98, 97, 96, 95.5, 96, 97, 98, 99, 100, 100, 100, 100, 100];
const day2 = [100, 101, 102, 103, 102, 101, 99, 97, 95, 93, 91, 95.6, 97, 99, 101, 103, 105, 107, 109, 110, 111, 112, 111, 110];
const two = [...path(D0, day1), ...path(D0 + DAY, day2, 100)];
const P = (o: Partial<AmdParams> = {}): AmdParams => ({ ...AMD_DEFAULTS, day: 'utc', pad: 0, ...o });
const walk = (n: number, tf = HOUR, seed = 11): Bar[] => {
  let s = seed, c = 1000;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: n }, (_, i) => {
    const o = c;
    c = o + (rnd() - 0.5) * 6;
    return { t: D0 + i * tf, o, h: Math.max(o, c) + rnd() * 2, l: Math.min(o, c) - rnd() * 2, c, v: 1 };
  });
};
const mirror = (b: Bar[]): Bar[] => b.map((x) => ({ ...x, o: 200 - x.o, h: 200 - x.l, l: 200 - x.h, c: 200 - x.c }));

describe('AMD Model: higher-timeframe candles', () => {
  it('days from New York midnight, 18:00 or UTC, across the clock change', () => {
    const at = (t: number, day: 'ny0' | 'ny18' | 'utc', tf = DAY) => new Date(amdEnd(t, tf, day, true)).toISOString();
    expect(at(U(2026, 1, 20, 12), 'ny0')).toBe('2026-02-21T05:00:00.000Z');
    expect(at(U(2026, 1, 20, 12), 'ny18')).toBe('2026-02-20T23:00:00.000Z');
    expect(at(U(2026, 1, 20, 12), 'utc')).toBe('2026-02-21T00:00:00.000Z');
    // 8 March 2026: that New York day has 23 hours.
    expect(at(U(2026, 2, 8, 6), 'ny0')).toBe('2026-03-09T04:00:00.000Z');
    expect(at(U(2026, 1, 20, 12), 'ny0', 4 * HOUR)).toBe('2026-02-20T13:00:00.000Z');
    expect(at(U(2026, 1, 20, 12), 'utc', TF_WEEK)).toBe('2026-02-23T00:00:00.000Z');
    expect(at(U(2026, 1, 20, 12), 'utc', TF_MONTH)).toBe('2026-03-01T00:00:00.000Z');
  });
  it('Sunday evening belongs to Monday when the market is shut on Saturdays', () => {
    const sun = U(2026, 1, 22, 23, 30), mon = U(2026, 1, 23, 15);
    expect(amdSlot(sun, DAY, 'ny0', false)).toBe(amdSlot(mon, DAY, 'ny0', false));
    expect(amdSlot(sun, TF_WEEK, 'ny0', false)).toBe(amdSlot(mon, TF_WEEK, 'ny0', false));
    expect(amdSlot(sun, DAY, 'ny0', true)).not.toBe(amdSlot(mon, DAY, 'ny0', true));
  });
  it('open, extremes, sweeps and whether it has closed', () => {
    const k = amdCandles(two, HOUR, DAY, 'utc', true);
    expect(k).toHaveLength(2);
    expect(k[1]).toMatchObject({ o: 100, h: 112.5, l: 90.5, c: 110, iLo: 34, iHi: 45, cut: false, closed: true });
    // The chart starts inside the first candle as far as the tool can know, so it sweeps nothing.
    expect(k[1].sweeps).toEqual([]);
    const three = amdCandles([...path(D0 - DAY, day1), ...two], HOUR, DAY, 'utc', true);
    expect(three[2].sweeps).toEqual([{ dir: 1, p: 95, from: 38, i: 56 }, { dir: -1, p: 105, from: 28, i: 64 }]);
    expect(amdCandles(two.slice(0, 40), HOUR, DAY, 'utc', true)[1].closed).toBe(false);
  });
  it('with the open bar', () => {
    const k = amdCandles(two, HOUR, DAY, 'utc', true)[1], x = { t: 0, o: 110, h: 120, l: 109, c: 119 };
    expect(withLive(k, x, true)).toEqual({ o: 100, h: 120, l: 90.5, c: 119 });
    expect(withLive(k, x, false)).toBe(x);
  });
});

describe('AMD Model: CISD', () => {
  const b = (rows: number[][]): Bar[] => rows.map(([o, h, l, c], i) => ({ t: i, o, h, l, c, v: 1 }));
  it('the open of the falling run that made the low', () => {
    const x = b([[10, 11, 9, 10.5], [10.5, 10.6, 8, 8.5], [8.5, 8.6, 6, 7], [7, 9, 6.5, 8.8]]);
    expect(cisdLevel(x, 2, 1, 0)).toEqual({ dir: 1, e: 2, k: 1, level: 10.5, ext: 6 });
    expect(cisdLevel(x, 2, 1, 2).level).toBe(8.5);
  });
  it('the numbers in the published picture: low bar rose, so the body before it counts', () => {
    // S&P 500 futures, 5m, 20 Feb 2026, 09:15 to 09:30, read from the picture.
    const x = b([[6856.5, 6858, 6849.75, 6849.75], [6850.25, 6854, 6848, 6850], [6850, 6855.75, 6849.75, 6852.75], [6852.75, 6865, 6847.25, 6863.25]]);
    const q = cisdLevel(x, 3, 1, 0);
    expect(q).toMatchObject({ k: 2, level: 6852.75, ext: 6847.25 });
    expect([1, 2, 2.5].map((n) => projection(q, n))).toEqual([6858.25, 6863.75, 6866.5]);
  });
  it('mirrored for a high', () => {
    const x = b([[10, 10.5, 9, 9.5], [9.5, 12, 9.4, 11.5], [11.5, 14, 11, 13], [13, 13.5, 12, 12.2]]);
    expect(cisdLevel(x, 2, -1, 0)).toEqual({ dir: -1, e: 2, k: 1, level: 9.5, ext: 14 });
  });
});

describe('AMD Model: models and trades', () => {
  const bars = [...path(D0 - DAY, day1), ...two];
  const res = runAmdModel(bars, HOUR, P(), true);
  it('accumulation to the high, manipulation to the low, then distribution', () => {
    const m = res.models[2];
    expect(m).toMatchObject({ dir: 1, aEnd: 51, mEnd: 58, phase: 'D', swept: true });
    expect(cisdOf(m)).toMatchObject({ e: 58, k: 52, level: 103, ext: 90.5, at: 64 });
  });
  it('trades the CISD close; stop at the low, target the 4th projection, out with the next candle', () => {
    expect(res.signals).toHaveLength(1);
    expect(res.trades[0]).toMatchObject({ i: 64, dir: 1, entry: 105, stop: 90.5, target: 153 });
    const next = runAmdModel([...bars, ...path(D0 + 2 * DAY, [111, 112], 110)], HOUR, P(), true).trades[0];
    expect(next).toMatchObject({ exitI: 72, timed: true, win: true });
    expect(next.r).toBeCloseTo((111 - 105) / 14.5, 9);
    expect(runAmdModel(bars, HOUR, P({ target: 'p1' }), true).trades[0].target).toBe(115.5);
    expect(runAmdModel(bars, HOUR, P({ target: 'rr', rr: 1 }), true).trades[0].target).toBeCloseTo(119.5, 9);
    expect(runAmdModel(bars, HOUR, P({ minRr: 5 }), true).trades).toEqual([]);
  });
  it('mirrored day, filters, and the switch for the sweep', () => {
    const m = runAmdModel(mirror(bars), HOUR, P(), true);
    expect(m.models[2]).toMatchObject({ dir: -1, aEnd: 51, mEnd: 58 });
    expect(m.trades[0]).toMatchObject({ i: 64, dir: -1, entry: 95, stop: 109.5, target: 47 });
    expect(runAmdModel(bars, HOUR, P({ bias: 'bear' }), true).trades).toEqual([]);
    // Nothing swept on the second day; without the filter it trades all the same.
    expect(runAmdModel(two, HOUR, P(), true).signals).toEqual([]);
    expect(runAmdModel(two, HOUR, P({ sweep: false }), true).signals.length).toBeGreaterThan(0);
  });
  it('phases of an open candle', () => {
    const at = (n: number) => runAmdModel(bars.slice(0, n), HOUR, P(), true).models[2];
    expect(at(49)).toMatchObject({ dir: 0, phase: 'A' });
    expect(at(59)).toMatchObject({ dir: -1 });
    expect(at(65)).toMatchObject({ dir: 1, phase: 'D' });
  });
  it('a waiting CISD can confirm in the next candle when asked', () => {
    const low = [100, 101, 102, 103, 102, 101, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 99, 97, 95, 93, 91];
    const x = [...path(D0 - DAY, day1), ...path(D0, day1), ...path(D0 + DAY, low, 100), ...path(D0 + 2 * DAY, [94, 97, 101, 102], 91)];
    expect(runAmdModel(x, HOUR, P(), true).signals.filter((s) => s.carried)).toEqual([]);
    expect(runAmdModel(x, HOUR, P({ between: true }), true).signals.filter((s) => s.carried)).toMatchObject([{ i: 74, dir: 1, swept: true }]);
  });
  it('trades and signals never change when bars are added', () => {
    const b = walk(1500), p = P({ sweep: false, between: true, target: 'p3' }), all = runAmdModel(b, HOUR, p, true);
    expect(all.trades.length).toBeGreaterThan(20);
    for (const n of [400, 777, 1203]) {
      const cut = runAmdModel(b.slice(0, n), HOUR, p, true);
      expect(cut.signals.map((s) => [s.i, s.dir, s.cisd.level])).toEqual(all.signals.filter((s) => s.i < n).map((s) => [s.i, s.dir, s.cisd.level]));
      expect(cut.trades.map((t) => [t.i, t.stop, t.target])).toEqual(all.trades.filter((t) => t.i < n).map((t) => [t.i, t.stop, t.target]));
      expect(cut.trades.filter((t) => t.exitI !== undefined).map((t) => [t.exitI, t.r])).toEqual(all.trades.filter((t) => t.exitI! < n).map((t) => [t.exitI, t.r]));
    }
  });
  it('needs a higher timeframe of at least four candles', () => {
    expect(amdProblem(HOUR, DAY)).toBe('');
    expect(amdProblem(DAY, DAY)).not.toBe('');
    expect(runAmdModel(bars, HOUR, P({ map: 1 }), true).models).toEqual([]);
  });
});

it('AMD Model: colour changes, key opens, displacement, equal highs', () => {
  const r = runAmdModel(two, HOUR, P(), true);
  expect(r.flips.filter((q) => q.i >= 24).map((q) => [q.i, q.dir])).toEqual([[30, -1], [38, 1]]);
  const o = keyOpens(two, HOUR, ['0000', '0930']);
  expect(o[0]).toMatchObject({ i: 5, time: '0000', p: two[5].o, to: 28 });
  expect(o[1]).toMatchObject({ i: 14, time: '0930' });
  const flat = path(D0, Array.from({ length: 30 }, (_, i) => 100 + (i % 2)), 101);
  expect(displacements(flat, 20, 4)).toEqual([]);
  expect(displacements([...flat, { ...flat[29], o: 100, c: 130 }], 20, 4)).toEqual([30]);
  const tops = path(D0, [100, 102, 104, 106, 104, 102, 100, 102, 104, 106.02, 104, 102, 100, 103, 108]);
  const q = equalLevels(tops, tops.map(() => 1), 3, 0.1).filter((x) => x.dir === 1);
  // Two candles share each top; the later one counts.
  expect(q).toEqual([{ dir: 1, i0: 4, i1: 10, at: 13, taken: 14, p: 106.52 }]);
  expect(equalLevels(tops, tops.map(() => 1), 3, 0.01).filter((x) => x.dir === 1)).toEqual([]);
});

it('AMD Model: texts route and carry the plan; damaged settings fall back', () => {
  const r = runAmdModel([...path(D0 - DAY, day1), ...two], HOUR, P(), true), text = tradeText('AMD Model', r.trades[0], 'ES', f, amdTail(r.signals[0]));
  expect(strategyOfText(text)).toBe('AMD Model');
  expect(planFromText(text)).toMatchObject({ entry: 105, stop: 90.5 });
  for (const t of [amdFormedText(r.signals[0], 'ES', f), amdFlipText(1, '1D', 'ES', '1'), amdEqualText(-1, 'ES', '1')]) expect(strategyOfText(t)).toBe('AMD Model');
  expect(timeLeft(((3 * 24 + 4) * 3600 + 5 * 60 + 6) * 1000)).toBe('3d 04:05:06');
  expect(timeLeft(-5)).toBe('00:00:00');
  expect(loadTool('{"enabled":true,"map":"2","day":"x","p1":-3,"cA":"blue"}', AMD_UI, AMD_GROUPS)).toEqual({ ...AMD_UI, enabled: true, map: 2, p1: 0 });
});
