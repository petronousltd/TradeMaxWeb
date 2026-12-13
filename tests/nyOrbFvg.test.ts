import { describe, expect, it } from 'vitest';
import { DEFAULT_ORB, nyTime, OrbBar, runOrb } from '../src/indicators/nyOrbFvg';

// 3 Nov 2026 is EST (UTC−5): 9:00 New York = 14:00 UTC.
const T0 = Date.UTC(2026, 10, 3, 14, 0);
const M = 60_000;
const bar = (min: number, o: number, h: number, l: number, c: number): OrbBar => ({ t: T0 + min * M, o, h, l, c });
const day: OrbBar[] = [
  ...[0, 1, 2, 3, 4].map((m) => bar(m, 100, m === 2 ? 101 : 100.5, m === 3 ? 99 : 99.5, 100)), // range 99–101
  bar(5, 100.4, 101.2, 100.2, 101.1), // closes outside the range
  bar(6, 101.1, 103.2, 101.0, 103.0), // displacement
  bar(7, 103.0, 103.8, 101.6, 103.5), // low 101.6 > 101.2 → bullish FVG 101.2–101.6 outside the range
  bar(8, 103.4, 103.5, 101.5, 102.0), // taps the FVG
  bar(9, 102.0, 103.7, 101.9, 103.6), // bullish engulfing → bounce entry
  bar(10, 103.6, 110.5, 103.5, 110.2), // both targets reached
  ...Array.from({ length: 30 }, (_, k) => bar(11 + k, 110, 110.3, 109.8, 110)),
];

describe('NY 9:00 range + FVG scalp', () => {
  it('reads New York time across DST', () => {
    expect(nyTime(T0)).toEqual({ day: '2026-11-03', min: 540 });
    expect(nyTime(Date.UTC(2026, 6, 1, 13, 0)).min).toBe(540); // summer: 9:00 NY = 13:00 UTC
  });

  it('bounce rule: FVG outside the range, tap, engulfing → entry, stop below the candle, 2R', () => {
    const [d] = runOrb(day);
    expect(d).toMatchObject({ day: '2026-11-03', hi: 101, lo: 99 });
    expect(d.fvg).toMatchObject({ dir: 1, bot: 101.2, top: 101.6 });
    expect(d.trade).toMatchObject({ dir: 1, entry: 103.6, stop: 101.9, how: 'target', r: 2 });
    expect(d.trade!.target).toBeCloseTo(103.6 + 2 * 1.7, 9);
  });

  it('basic entry: the FVG candle close, stop at the candle that closed outside the range', () => {
    const [d] = runOrb(day, { ...DEFAULT_ORB, bounce: false });
    expect(d.trade).toMatchObject({ dir: 1, entry: 103.5, stop: 100.2 });
    expect(d.trade!.target).toBeCloseTo(103.5 + 2 * 3.3, 9);
  });

  it('wicks alone do not count, and the short side is the mirror', () => {
    const wickOnly = day.map((b, i) => (i === 7 ? { ...b, l: 101.1 } : b)); // gap closed by a wick → no FVG on that bar
    expect(runOrb(wickOnly)[0].fvg?.i).not.toBe(7);
    const mir = day.map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));
    const [d] = runOrb(mir);
    expect(d.trade).toMatchObject({ dir: -1, how: 'target', r: 2 });
  });

  it('range completeness by time: a missing minute keeps the day, a gap at the history start fakes nothing', () => {
    const [d] = runOrb(day.filter((x) => x.t !== T0 + M));
    expect(d).toMatchObject({ hi: 101, lo: 99 });
    expect(runOrb([bar(-60, 100, 100, 100, 100), day[0], day[1]])).toEqual([]);
  });

  it('no look-ahead: a day still in progress shows the FVG and waits', () => {
    const [d] = runOrb(day.slice(0, 9)); // up to the tap, before the engulfing candle
    expect(d.status).toBe('fvg');
    expect(d.trade).toBeUndefined();
  });
});
