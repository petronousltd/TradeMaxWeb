import { describe, expect, it } from 'vitest';
import { atmIv, containment, dailyHv, dailyWallStats, expectedRange, mmLevels, normInv, OhlcBar, parseDvol, realizedVol, sessionStart, wallSignal } from '../src/analysis/ivWalls';
import { OptionQuote } from '../src/analysis/options';
import { newYorkOffsetMs } from '../src/feeds/vendors/common';
import { optionsCurrency } from '../src/ui/ivWallsMount';

const H = 3_600_000;
const DAY = 24 * H;
const T0 = Date.UTC(2026, 9, 30);

describe('IV walls', () => {
  it('inverse normal matches known quantiles', () => {
    expect(normInv(0.5)).toBeCloseTo(0, 9);
    expect(normInv(0.95)).toBeCloseTo(1.644854, 5);
    expect(normInv(0.975)).toBeCloseTo(1.959964, 5);
    expect(normInv(0.01)).toBeCloseTo(-2.326348, 5);
  });

  it('90 % expected range: open × e^(±1.645 σ √(1/365))', () => {
    const w = expectedRange(100_000, 0.5, { prob: 0.9, yearDays: 365 });
    const m = 1.644854 * 0.5 * Math.sqrt(1 / 365);
    expect(w.upper).toBeCloseTo(100_000 * Math.exp(m), 0);
    expect(w.lower).toBeCloseTo(100_000 * Math.exp(-m), 0);
    expect(w.upper - 100_000).toBeGreaterThan(4000); // ≈ 4.4 % for 50 % vol
    expect(expectedRange(100, 0.2, { yearDays: 252 }).upper).toBeCloseTo(100 * Math.exp((1.644854 * 0.2) / Math.sqrt(252)), 6);
  });

  it('realised vol annualises bar returns', () => {
    // Alternating ±1 % 5-minute returns: std ≈ 1 %, 288 bars a day, 365 days.
    const bars: OhlcBar[] = [];
    let p = 100;
    for (let i = 0; i < 300; i++) {
      p *= i % 2 ? 1.01 : 1 / 1.01;
      bars.push({ t: i * 300_000, o: p, h: p, l: p, c: p });
    }
    const hv = realizedVol(bars, 300_000, { yearDays: 365 })!;
    expect(hv).toBeCloseTo(0.00995 * Math.sqrt(288 * 365), 1);
    expect(realizedVol(bars.slice(0, 10), 300_000)).toBeUndefined();
  });

  it('ATM IV from the nearest expiry at least 12 h out; ceiling / floor from gamma walls', () => {
    const now = T0;
    const exp1 = now + 6 * H; // too close
    const exp2 = now + 2 * DAY;
    const q = (type: 'call' | 'put', strike: number, expiry: number, iv: number, oi: number): OptionQuote => ({
      instrument: `BTC-${strike}-${type}`,
      type,
      strike,
      expiry,
      oi,
      multiplier: 1,
      iv,
      underlying: 100_000,
      markBtc: 0,
      markUsd: 0,
      volume: 0,
    });
    const opts = [
      q('call', 100_000, exp1, 0.9, 10),
      q('call', 100_000, exp2, 0.5, 100),
      q('put', 100_000, exp2, 0.52, 100),
      q('call', 105_000, exp2, 0.55, 5000),
      q('put', 95_000, exp2, 0.6, 4000),
      q('call', 110_000, exp2, 0.6, 10),
    ];
    expect(atmIv(opts, now)).toEqual({ iv: 0.51, expiry: exp2 });
    const mm = mmLevels(opts, 100_000, now);
    expect(mm.ceiling).toBe(105_000);
    expect(mm.floor).toBe(95_000);
  });

  it('session start: UTC midnight for crypto, 18:00 New York for CME', () => {
    expect(sessionStart(T0 + 5 * H, 'utc', newYorkOffsetMs)).toBe(T0);
    // 30 Oct 2026 14:00 UTC = 10:00 EDT → the session opened 29 Oct 18:00 EDT = 22:00 UTC.
    expect(sessionStart(T0 + 14 * H, 'cme', newYorkOffsetMs)).toBe(T0 - 2 * H);
    // 23:00 UTC = 19:00 EDT → today's 18:00 EDT session.
    expect(sessionStart(T0 + 23 * H, 'cme', newYorkOffsetMs)).toBe(T0 + 22 * H);
  });

  it('wall rejection: reach the wall and close back inside, graded when the MM level lines up', () => {
    const w = expectedRange(100_000, 0.5);
    const up = w.upper;
    const rej: OhlcBar = { t: 1, o: up - 300, h: up + 50, l: up - 400, c: up - 350 };
    const s = wallSignal([rej], w, { ceiling: up + 200 })!;
    expect(s).toMatchObject({ dir: 'short', wall: up, aligned: true, level: up + 200, entry: up - 350, score: 80 });
    expect(s.stop).toBeGreaterThan(rej.h);
    expect(s.targets[1]).toBe(w.anchor);
    expect(s.targets[0]).toBeLessThan(s.entry);
    // Not aligned when the ceiling is far away; filtered out with alignedOnly.
    expect(wallSignal([rej], w, { ceiling: up * 1.05 })!.aligned).toBe(false);
    expect(wallSignal([rej], w, { ceiling: up * 1.05 }, { alignedOnly: true })).toBeUndefined();
    // Closing above the wall is a breakout, not a rejection.
    expect(wallSignal([{ ...rej, c: up + 40 }], w)).toBeUndefined();
    // Never reached the wall.
    expect(wallSignal([{ t: 1, o: 100_000, h: 100_500, l: 99_800, c: 100_100 }], w)).toBeUndefined();
    // Lower wall: long.
    const lo = w.lower;
    const l = wallSignal([{ t: 2, o: lo + 300, h: lo + 400, l: lo - 30, c: lo + 350 }], w, { floor: lo - 100 })!;
    expect(l).toMatchObject({ dir: 'long', aligned: true });
    expect(l.stop).toBeLessThan(lo - 30);
  });

  it('containment counts complete sessions that stayed inside their walls', () => {
    const bars: OhlcBar[] = [];
    for (let d = 0; d < 6; d++)
      for (let h = 0; h < 24; h++) {
        const t = T0 + d * DAY + h * H;
        const big = d === 3 && h === 12; // one session breaks out
        bars.push({ t, o: 100, h: big ? 120 : 100.5, l: 99.5, c: 100 });
      }
    const r = containment(bars, (ts) => sessionStart(ts, 'utc', newYorkOffsetMs), () => 0.5)!;
    expect(r.sessions).toBe(4); // the first and last sessions are skipped
    expect(r.inside).toBe(3);
    expect(r.rate).toBe(0.75);
  });

  it('options chain only for BTC / ETH symbols', () => {
    expect(optionsCurrency('BTCUSDT')).toBe('BTC');
    expect(optionsCurrency('XBTUSD')).toBe('BTC');
    expect(optionsCurrency('tBTCUSD')).toBe('BTC');
    expect(optionsCurrency('ETH-PERPETUAL')).toBe('ETH');
    expect(optionsCurrency('NQ')).toBeUndefined();
  });

  it('daily wall test: σ known at each open, touched days that closed back inside, running day excluded', () => {
    const days: OhlcBar[] = [];
    for (let i = 0; i < 12; i++) days.push({ t: T0 + i * DAY, o: 100, h: 101, l: 99, c: 100 });
    days[3] = { ...days[3], h: 110, c: 100.5 }; // reached the upper wall, closed back inside
    days[6] = { ...days[6], l: 90, c: 91 }; // broke below and closed outside
    days[11] = { ...days[11], h: 150 }; // today (still running) — ignored
    const st = dailyWallStats(days, () => 0.5, { prob: 0.9, yearDays: 365, source: 'iv' })!;
    expect(st).toEqual({ days: 11, inside: 9, rate: 9 / 11, touched: 2, closedInside: 1, source: 'iv' });
    expect(dailyWallStats(days.slice(0, 4), () => 0.5)).toBeUndefined();
    expect(dailyHv(days, 5)).toBeUndefined(); // needs 20 prior days
  });

  it('parses Deribit DVOL rows into σ at each day open', () => {
    const m = parseDvol([[T0, 38.8, 39, 37, 38.5], [T0 + DAY, 41.99, 44.25, 37.02, 39.69], ['x']]);
    expect(m.get(T0)).toBeCloseTo(0.388, 6);
    expect(m.get(T0 + DAY)).toBeCloseTo(0.4199, 6);
    expect(m.size).toBe(2);
  });
});
