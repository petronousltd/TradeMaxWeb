import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import { overnightTfOk, runOvernightLong } from '../src/indicators/overnightLong';
import { pctStats, type PctTrade } from '../src/indicators/pctTrades';
import { NIGHT_LONG_DEFAULTS, nightLongProblem, runNightLong } from '../src/indicators/nightLong';
import { pctHit } from '../src/indicators/toolkitRows';
import { closePlace, runWeakClose, WEAK_CLOSE_DEFAULTS, type WeakCloseParams } from '../src/indicators/weakClose';
import { eventOfText, strategyOfText } from '../src/notify/rules';
import { loadTool } from '../src/ui/chartTool';
import { NIGHT_LONG_GROUPS, NIGHT_LONG_UI, OVN_GROUPS, OVN_SELLS, OVN_UI, pctInText, pctOutText, WEAK_CLOSE_GROUPS, WEAK_CLOSE_UI, weakCloseSells } from '../src/ui/pctTradesMount';

const M30 = 1_800_000;
// Monday 1 June 2026, midnight UTC (New York is 4 h behind): 48 bars a day, 09:30 = bar 27, the bar ending 16:00 = bar 39.
const T0 = Date.UTC(2026, 5, 1);
/** Price = the bar's number, so every result shows which bars were used. */
const make = (days: number, t0 = T0): Bar[] => Array.from({ length: days * 48 }, (_, i) => ({ t: t0 + i * M30, o: 1000 + i, h: 1001 + i, l: 999 + i, c: 1000 + i, v: 1 }));
const DAY = 48;

describe('Overnight Long', () => {
  it('buys the 16:00 close, sells at the close of the next session\'s first bar, and skips the warm-up', () => {
    const r = runOvernightLong(make(4), M30);
    // Day 0's close is bar 39, inside the 50 warm-up bars.
    expect(r.map((t) => [t.i, t.exitI])).toEqual([[DAY + 39, 2 * DAY + 27], [2 * DAY + 39, 3 * DAY + 27], [3 * DAY + 39, undefined]]);
    expect(r[0]).toMatchObject({ entry: 1000 + DAY + 39, exit: 1000 + 2 * DAY + 27 });
    expect(r[0].pct).toBeCloseTo(((1000 + 2 * DAY + 27) / (1000 + DAY + 39) - 1) * 100, 9);
  });
  it('holds Friday\'s trade to Monday and does nothing at the weekend', () => {
    const r = runOvernightLong(make(9), M30);
    const fri = r.find((t) => t.i === 4 * DAY + 39)!;
    expect(fri.exitI).toBe(7 * DAY + 27);
    expect(r.some((t) => t.i >= 5 * DAY && t.i < 7 * DAY)).toBe(false);
  });
  it('follows New York time in winter', () => {
    // 09:30 = 14:30 UTC = bar 29; the bar ending 16:00 = 41.
    expect(runOvernightLong(make(3, Date.UTC(2026, 11, 7)), M30)[0]).toMatchObject({ i: DAY + 41, exitI: 2 * DAY + 29 });
  });
  it('an early close gives no buy, and an open trade is not bought twice', () => {
    const b = make(5);
    const early = b.filter((_, i) => i !== 2 * DAY + 39);
    expect(runOvernightLong(early, M30).map((t) => early[t.i].t)).toEqual([DAY + 39, 3 * DAY + 39, 4 * DAY + 39].map((i) => b[i].t));
    const gap = b.filter((_, i) => i < 2 * DAY || i >= 3 * DAY);
    expect(runOvernightLong(gap, M30)[0]).toMatchObject({ i: DAY + 39, exitI: 2 * DAY + 27 });
  });
  it('never repaints', () => {
    const b = make(20), all = runOvernightLong(b, M30);
    for (const n of [200, 431, 700]) expect(runOvernightLong(b.slice(0, n), M30).map((t) => t.i)).toEqual(all.filter((t) => t.i < n).map((t) => t.i));
  });
  it('timeframes that reach both 09:30 and 16:00', () => {
    expect([1, 3, 5, 15, 30].every((m) => overnightTfOk(m * 60_000))).toBe(true);
    expect([4, 20, 60, 240, 1440].some((m) => overnightTfOk(m * 60_000))).toBe(false);
  });
  it('statistics in %', () => {
    expect(pctStats([{ i: 0, entry: 1, pct: 2 }, { i: 1, entry: 1, pct: -1 }, { i: 2, entry: 1 }])).toEqual({ closed: 2, wins: 1, winRate: 50, avg: 0.5, total: 1, worst: -1 });
    expect(pctStats([]).avg).toBeNaN();
  });
  it('scanner rows: waiting, in trade, just closed', () => {
    const b = make(4), hit = (n: number) => pctHit(b.slice(0, n), runOvernightLong(b.slice(0, n), M30), M30, { waits: 'waits', sells: OVN_SELLS });
    expect(hit(60)).toMatchObject({ rank: 0, key: '', record: 'no closed trades' });
    const open = hit(DAY + 40);
    expect(open).toMatchObject({ rank: 7, dir: 1, stage: 'in trade', tags: ['new'] });
    expect(open.lines[0]).toBe('entry 1087.00 · no stop');
    const done = hit(2 * DAY + 28);
    expect(done.rank).toBe(4);
    expect(done.stage).toBe('won +3.31 %');
    expect(done.key).not.toBe(open.key);
    expect(hit(2 * DAY + 32).rank).toBe(0);
    const line = (h: ReturnType<typeof hit>) => `Overnight Long scan · NQ 30m · LONG ${h.stage} · ${h.lines.join(' · ')}`;
    expect([eventOfText('Overnight Long', line(open)), eventOfText('Overnight Long', line(done))]).toEqual(['entry', 'exit']);
  });
  it('settings and alerts', () => {
    expect(OVN_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(OVN_UI).filter((k) => k !== 'enabled').sort());
    expect(loadTool(JSON.stringify(OVN_UI), OVN_UI, OVN_GROUPS)).toEqual(OVN_UI);
    const t = { i: 1, entry: 100, exitI: 2, exit: 101, pct: 1, why: 'next session' };
    for (const s of [pctInText('Overnight Long', t, 'NQ', String, OVN_SELLS), pctOutText('Overnight Long', t, 'NQ', String)]) expect(strategyOfText(s)).toBe('Overnight Long');
  });
});

describe('Weak Close Bounce', () => {
  const D = 86_400_000;
  // Bar 60 of the daily series is a Monday.
  const D0 = Date.UTC(2026, 5, 1) - 60 * D;
  const x = (t: number, c: number, l = c - 5, h = c + 5): Bar => ({ t, o: c, h, l, c, v: 1 });
  const daily = (over: Record<number, [c: number, l: number, h: number]>, n = 70) => Array.from({ length: n }, (_, i) => (over[i] ? x(D0 + i * D, ...over[i]) : x(D0 + i * D, 100)));
  const run = (over: Record<number, [number, number, number]>, p: Partial<WeakCloseParams> = {}, n = 70) => runWeakClose(daily(over, n), { ...WEAK_CLOSE_DEFAULTS, ...p }, D);
  const weak: [number, number, number] = [91, 90, 100];

  it('has the script\'s rules as defaults', () => {
    expect(WEAK_CLOSE_DEFAULTS).toEqual({ limit: 20, skip: 5, timed: true, flat: '1600', perDay: 0 });
    expect(closePlace({ h: 100, l: 90, c: 92 })).toBeCloseTo(20, 9);
    expect(closePlace({ h: 100, l: 100, c: 100 })).toBeNaN();
  });
  it('buys at 20 % or less, sells on a close above the entry', () => {
    const r = run({ 60: [92, 90, 100] });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ i: 60, entry: 92, exitI: 61, exit: 100, why: 'close above the entry' });
    expect(r[0].pct).toBeCloseTo((100 / 92 - 1) * 100, 9);
    expect(run({ 60: [92.1, 90, 100] })).toEqual([]);
  });
  it('daily: one bar at most with the closing time, until a higher close without it', () => {
    const over = { 60: weak, 61: [90, 85, 95], 62: [89, 84, 94] } as Record<number, [number, number, number]>;
    expect(run(over)[0]).toMatchObject({ exitI: 61, why: 'closing time' });
    expect(run(over)[0].pct).toBeLessThan(0);
    expect(run(over, { timed: false })[0]).toMatchObject({ exitI: 63, why: 'close above the entry' });
  });
  it('no buys on Fridays, nor on a weak bar straight after a weak one', () => {
    // Bar 64 is a Friday, stamped midnight UTC = Thursday evening in New York.
    expect(run({ 64: weak })).toEqual([]);
    expect(run({ 63: weak }).map((t) => t.i)).toEqual([63]);
    expect(run({ 64: weak }, { skip: -1 }).map((t) => t.i)).toEqual([64]);
    expect(run({ 60: weak, 61: [81, 80, 90], 62: [71, 70, 80] }).map((t) => t.i)).toEqual([60]);
    expect(run({ 60: weak, 62: weak }).map((t) => t.i)).toEqual([60, 62]);
  });
  it('nothing in the warm-up', () => expect(run({ 48: weak })).toEqual([]));
  it('intraday: closed by the bar that reaches 16:00 New York, own weekday, daily limit', () => {
    const M5 = 300_000;
    const go = (from: number, p: Partial<WeakCloseParams> = {}) => {
      const b = Array.from({ length: 288 }, (_, i) => x(from + i * M5, 100));
      for (let i = 200; i < 288; i++) b[i] = x(from + i * M5, i === 200 ? 91 : 90, i === 200 ? 90 : 85, i === 200 ? 100 : 95);
      return runWeakClose(b, { ...WEAK_CLOSE_DEFAULTS, ...p }, M5);
    };
    // The bar that ends at 16:00 New York in June is 239.
    expect(go(T0)[0]).toMatchObject({ i: 200, exitI: 239, why: 'closing time' });
    expect(go(T0, { flat: '1500' })[0]).toMatchObject({ exitI: 227 });
    expect(go(T0, { timed: false })[0].exitI).toBeUndefined();
    expect(go(T0 + 3 * D)).toHaveLength(1);
    expect(go(T0 + 4 * D)).toEqual([]);
    const twice = Array.from({ length: 288 }, (_, i) => (i === 180 || i === 190 ? x(T0 + i * M5, 91, 90, 100) : x(T0 + i * M5, 100)));
    expect(runWeakClose(twice, WEAK_CLOSE_DEFAULTS, M5)).toHaveLength(2);
    expect(runWeakClose(twice, { ...WEAK_CLOSE_DEFAULTS, perDay: 1 }, M5)).toHaveLength(1);
  });
  it('never repaints', () => {
    let s = 7;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    const b = Array.from({ length: 2000 }, (_, i) => x(T0 + i * 300_000, 100 + rnd() * 4, 99 - rnd(), 105 + rnd()));
    const find = (n: number): PctTrade[] => runWeakClose(b.slice(0, n), WEAK_CLOSE_DEFAULTS, 300_000);
    const all = find(2000);
    expect(all.length).toBeGreaterThan(20);
    for (const n of [600, 1111, 1700]) {
      const part = find(n);
      expect(part.map((t) => t.i)).toEqual(all.filter((t) => t.i < n).map((t) => t.i));
      for (const [k, t] of part.entries()) if (t.exitI !== undefined) expect(t).toEqual(all[k]);
    }
  });
  it('settings and alerts', () => {
    expect(WEAK_CLOSE_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(WEAK_CLOSE_UI).filter((k) => k !== 'enabled').sort());
    expect(loadTool(JSON.stringify(WEAK_CLOSE_UI), WEAK_CLOSE_UI, WEAK_CLOSE_GROUPS)).toEqual(WEAK_CLOSE_UI);
    expect(weakCloseSells(WEAK_CLOSE_DEFAULTS)).toBe('sold on a close above the entry or at 16:00 New York');
    const t = { i: 1, entry: 100, exitI: 2, exit: 99, pct: -1, why: 'closing time' };
    for (const s of [pctInText('Weak Close Bounce', t, 'NQ', String, ''), pctOutText('Weak Close Bounce', t, 'NQ', String)]) expect(strategyOfText(s)).toBe('Weak Close Bounce');
  });
});

describe('Night Long', () => {
  const M15 = 900_000;
  // T0 is midnight UTC in June: 18:00 New York = 22:00 UTC, 09:30 = 13:30 UTC.
  const bars = (n: number, skip: (t: number) => boolean = () => false): Bar[] =>
    Array.from({ length: n }, (_, i) => ({ t: T0 + i * M15, o: 100 + i, h: 101 + i, l: 99 + i, c: 100 + i, v: 1 })).filter((x) => !skip(x.t));
  const at = (d: number, h: number, m: number) => T0 + d * 86_400_000 + h * 3_600_000 + m * 60_000;
  it('buys the first candle from 18:00 and sells on the one that ends at 09:30, every night', () => {
    expect(NIGHT_LONG_DEFAULTS).toEqual({ from: '1800', minutes: 15, flat: '0930' });
    const b = bars(96 * 3), r = runNightLong(b, NIGHT_LONG_DEFAULTS, M15);
    expect(r.map((t) => [b[t.i].t, t.exitI && b[t.exitI].t])).toEqual([[at(0, 22, 0), at(1, 13, 15)], [at(1, 22, 0), at(2, 13, 15)], [at(2, 22, 0), undefined]]);
    expect(r[0]).toMatchObject({ entry: b[r[0].i].c, exit: b[r[0].exitI!].c, why: 'closing time' });
  });
  it('one entry a night on faster candles, none when the window has no candle', () => {
    const fast = Array.from({ length: 600 }, (_, i) => ({ t: T0 + i * 300_000, o: 1, h: 2, l: 1, c: 1, v: 1 }));
    expect(runNightLong(fast, NIGHT_LONG_DEFAULTS, 300_000)).toHaveLength(2);
    expect(runNightLong(bars(192, (t) => t === at(0, 22, 0)), NIGHT_LONG_DEFAULTS, M15).map((t) => t.entry)).toHaveLength(1);
  });
  it('a gap at the closing time closes on the next candle', () => {
    const b = bars(192, (t) => t >= at(1, 13, 0) && t < at(1, 15, 0)), r = runNightLong(b, NIGHT_LONG_DEFAULTS, M15);
    expect(b[r[0].exitI!].t).toBe(at(1, 15, 0));
  });
  it('timeframes, settings and alerts', () => {
    expect([1, 5, 15, 30].map((m) => nightLongProblem(NIGHT_LONG_DEFAULTS, m * 60_000))).toEqual(['', '', '', '']);
    expect(nightLongProblem(NIGHT_LONG_DEFAULTS, 3_600_000)).toMatch(/faster chart/);
    expect(NIGHT_LONG_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(NIGHT_LONG_UI).filter((k) => k !== 'enabled').sort());
    expect(strategyOfText(pctInText('Night Long', { i: 1, entry: 1 }, 'NQ', String, 'x'))).toBe('Night Long');
  });
});
