import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import { ORP_DEFAULTS, orpBoxes, orpLength, orpOffset, type OrpParams, orpPocTouches, orpProfile, orpState, runOrProfile } from '../src/indicators/orProfile';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { loadTool } from '../src/ui/chartTool';
import { ORP_GROUPS, ORP_UI, orpBreakText, orpFits, orpPocText, orpVolumeText } from '../src/ui/orProfileMount';

const M5 = 300_000, D = 86_400_000;
/** 09:30 New York on Tuesday 8 December 2026. */
const OPEN = Date.UTC(2026, 11, 8, 14, 30);
type C = [o: number, h: number, l: number, c: number, v?: number];
const at = (t0: number, list: C[]): Bar[] => list.map(([o, h, l, c, v = 10], k) => ({ t: t0 + k * M5, o, h, l, c, v }));
const run = (b: Bar[], p: Partial<OrpParams> = {}) => runOrProfile(b, { ...ORP_DEFAULTS, ...p });
/** 5m bars around the clock from a seeded walk. */
const walk = (n: number, seed = 5, t0 = OPEN - 40 * M5): Bar[] => {
  let s = seed, p = 20_000;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  return Array.from({ length: n }, (_, i) => {
    const o = p, c = o + (rnd() - 0.5) * 30;
    p = c;
    return { t: t0 + i * M5, o, h: Math.max(o, c) + rnd() * 8, l: Math.min(o, c) - rnd() * 8, c, v: 100 + rnd() * 100 + (rnd() > 0.97 ? 900 : 0) };
  });
};
const RANGE: C[] = [[100, 104, 98, 102], [102, 105, 101, 103], [103, 104, 99, 101]];

describe('Opening Range Profile: time', () => {
  it('offsets follow summer time', () => {
    const jan = Date.UTC(2026, 0, 10), jul = Date.UTC(2026, 6, 10), H = 3_600_000;
    expect((['ny', 'chicago', 'london', 'utc'] as const).map((z) => [orpOffset(jan, z) / H, orpOffset(jul, z) / H])).toEqual([[-5, -4], [-6, -5], [0, 1], [0, 0]]);
    expect(orpOffset(Date.UTC(2026, 2, 29, 0, 59), 'london')).toBe(0);
    expect(orpOffset(Date.UTC(2026, 2, 29, 1), 'london')).toBe(H);
    expect(orpOffset(Date.UTC(2026, 9, 25, 1), 'london')).toBe(0);
  });
  it('boxes, also over midnight; one the history starts inside is left out', () => {
    expect([orpLength('0930-1600'), orpLength('2000-0000'), orpLength('0000-0000')]).toEqual([390, 240, 1440]);
    const b = walk(3 * 288);
    const hours = (h: string) => orpBoxes(b, h, 'ny').map((s) => [new Date(b[s.from].t + orpOffset(b[s.from].t, 'ny')).toISOString().slice(11, 16), s.to - s.from + 1]);
    expect(hours('2000-0000')).toEqual([['20:00', 48], ['20:00', 48], ['20:00', 48]]);
    expect(hours('0200-0500')).toEqual([['02:00', 36], ['02:00', 36], ['02:00', 36]]);
    expect(hours('0000-0000')).toEqual([['00:00', 288], ['00:00', 288], ['00:00', 74]]);
  });
});

describe('Opening Range Profile: range', () => {
  it('three 5m bars, then crossings of its edges on the close', () => {
    const b = at(OPEN - M5, [[90, 91, 89, 90], ...RANGE, [101, 106, 100, 104], [104, 108, 103, 107], [107, 109, 104, 106], [106, 107, 96, 97], [97, 99, 95, 96]]);
    const r = run(b);
    expect(r.sessions).toHaveLength(1);
    expect(r.sessions[0].or).toEqual({ from: 1, hi: 105, lo: 98, done: 4 });
    expect(r.breaks).toEqual([{ i: 5, dir: 1, level: 105 }, { i: 7, dir: -1, level: 98 }]);
    expect(orpState(b, r)).toMatchObject({ text: 'Below the range', dir: -1 });
    expect(orpState(b.slice(0, 5), run(b.slice(0, 5))).text).toBe('Inside the range');
    expect(orpState(b.slice(0, 3), run(b.slice(0, 3))).text).toBe('Building the range');
    expect(orpState(b.slice(0, 1), run(b.slice(0, 1))).text).toBe('Waiting for the range');
  });
  it('breaks after the session count unless switched off', () => {
    const b = walk(4 * 288);
    const all = run(b).breaks, own = run(b, { inside: true });
    expect(own.breaks.length).toBeLessThan(all.length);
    for (const q of own.breaks) expect(own.sessions.some((s) => q.i > s.from && q.i <= s.to)).toBe(true);
  });
  it('the candle must fit in the range', () => {
    expect([orpFits(M5, '0930-0945'), orpFits(3 * M5, '0930-0945'), orpFits(6 * M5, '0930-0945'), orpFits(6 * M5, '0930-1000')]).toEqual([true, true, false, true]);
  });
});

describe('Opening Range Profile: volume profile', () => {
  const P = { ...ORP_DEFAULTS, rows: 12, gap: 2 };
  it('spreads volume over each bar; POC, high and low nodes', () => {
    // Twelve rows of one point; one-point bars set each row's volume.
    const vol = [20, 60, 25, 8, 30, 100, 40, 35, 5, 30, 70, 10];
    const b = at(OPEN, vol.map((v, k): C => [k, k + 1, k, k + 0.5, v]));
    const r = orpProfile(b, 0, 11, P)!;
    r.rows.forEach((v, k) => expect(v).toBeCloseTo(vol[k], 6));
    expect(r.nodes.map((q) => [q.kind, q.p])).toEqual([['POC', 5.5], ['HVN', 10.5], ['HVN', 1.5], ['LVN', 8.5]]);
    const wide = orpProfile(at(OPEN, [[0, 12, 0, 6, 24], [3, 3, 3, 3, 5]]), 0, 1, P)!;
    expect(wide.rows[3]).toBeCloseTo(7, 6);
    expect(wide.rows.reduce((x, y) => x + y)).toBeCloseTo(29, 6);
  });
  it('none without volume or range', () => {
    expect(orpProfile(at(OPEN, [[1, 2, 1, 2, 0]]), 0, 0, P)).toBeUndefined();
    expect(orpProfile(at(OPEN, [[1, 1, 1, 1, 5]]), 0, 0, P)).toBeUndefined();
  });
  it('previous nodes as magnets', () => {
    const b = walk(3 * 288), r = run(b), c = b[b.length - 1].c;
    const up = Math.min(...r.prev!.nodes.map((q) => q.p - c).filter((d) => d > 0)), dn = Math.min(...r.prev!.nodes.map((q) => c - q.p).filter((d) => d > 0));
    expect(orpState(b, r).magnet.dir).toBe(up < dn ? 1 : -1);
  });
});

describe('Opening Range Profile: volume marks and pressure', () => {
  const base: C[] = [[100, 101, 99, 100, 10], [100, 101, 99, 100, 12], [100, 101, 99, 100, 8], [100, 101, 99, 100, 10]];
  it('needs four session bars, then 3 standard deviations of the bars before', () => {
    const r = run(at(OPEN, [...base, [100, 101, 99, 100.5, 20]]));
    // mean 10, population deviation √2
    expect(r.impulses).toEqual([{ i: 4, dir: 1, size: '+7.1σ', shown: true }]);
    expect(r.pressure).toBe(3);
    expect(run(at(OPEN, [...base.slice(0, 3), [100, 101, 99, 99, 30]])).impulses).toEqual([]);
    const quiet = run(at(OPEN, [...base, [100, 101, 99, 99.5, 12]]));
    expect(quiet.impulses).toEqual([]);
    expect(quiet.pressure).toBeCloseTo(-Math.SQRT2, 6);
  });
  it('or 3 × the 20-bar average, only inside the session; close marks are not drawn', () => {
    const flat = (n: number): C[] => Array.from({ length: n }, () => [100, 101, 99, 100, 10]);
    const loud: C = [100, 101, 99, 99.5, 60];
    const r = run(at(OPEN - 25 * M5, [...flat(22), loud, ...flat(2), loud]));
    expect(r.impulses).toEqual([{ i: 25, dir: -1, size: '+4.0x', shown: true }]);
    const two = run(at(OPEN, [...base, [100, 101, 99, 101, 40], [101, 102, 100, 102, 400], [100, 101, 99, 100, 10], [102, 103, 101, 103, 4000]]));
    expect(two.impulses.map((q) => [q.i, q.shown])).toEqual([[4, true], [5, false], [7, true]]);
  });
  it('equal volumes give none', () => {
    const r = run(walk(600).map((x) => ({ ...x, v: 0.1 })));
    expect(r.impulses).toEqual([]);
    expect(r.pressure).toBe(0);
  });
});

describe('Opening Range Profile: day type and trend', () => {
  const day = (closes: number[]) => {
    const b = at(OPEN, closes.map((c, k): C => { const o = k ? closes[k - 1] : 100; return [o, Math.max(o, c), Math.min(o, c), c]; }));
    return run([...b, { ...b[0], t: OPEN + 7 * 3_600_000 }]).sessions[0].type;
  };
  it('by efficiency and share of the range', () => {
    expect(day([101, 102, 103, 104])).toBe('Strong uptrend');
    expect(day([99, 98, 97])).toBe('Strong downtrend');
    expect(day([110, 100, 106])).toBe('Uptrend');
    expect(day([110, 90, 101])).toBe('Chop / mean reverting');
    expect(run(at(OPEN, RANGE)).sessions[0].type).toBeUndefined();
  });
  it('score', () => {
    const up = at(OPEN, Array.from({ length: 60 }, (_, k): C => [100 + k, 101.5 + k, 99.5 + k, 101 + k]));
    expect(run(up).trend).toEqual({ score: 100, dir: 1 });
    expect(run(up.map((x) => ({ ...x, o: 300 - x.o, h: 300 - x.l, l: 300 - x.h, c: 300 - x.c }))).trend).toEqual({ score: 100, dir: -1 });
    expect(run(at(OPEN, Array.from({ length: 60 }, (_, k): C => [100, 101, 99, 100 + (k % 2)]))).trend.dir).toBe(0);
  });
});

it('Opening Range Profile: never repaints', () => {
  const b = walk(6 * 288), all = run(b);
  expect(all.sessions.length).toBeGreaterThan(4);
  expect(all.breaks.length).toBeGreaterThan(5);
  expect(all.impulses.length).toBeGreaterThan(5);
  const touches = orpPocTouches(b, all, ORP_DEFAULTS);
  expect(touches.length).toBeGreaterThan(0);
  for (const n of [500, 999, 1400]) {
    const r = run(b.slice(0, n));
    expect(r.breaks).toEqual(all.breaks.filter((q) => q.i < n));
    expect(r.impulses).toEqual(all.impulses.filter((q) => q.i < n));
  }
  const n = touches[0].i + 1;
  expect(orpPocTouches(b.slice(0, n), run(b.slice(0, n)), ORP_DEFAULTS)).toEqual(touches.slice(0, 1));
  expect(b[all.sessions[1].from].t - b[all.sessions[0].from].t).toBe(D);
});

it('Opening Range Profile: settings and alerts', () => {
  expect(ORP_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(ORP_UI).filter((k) => k !== 'enabled').sort());
  expect(loadTool(JSON.stringify(ORP_UI), ORP_UI, ORP_GROUPS)).toEqual(ORP_UI);
  const f = (v: number) => v.toFixed(2);
  const texts = [orpBreakText({ i: 1, dir: 1, level: 105 }, 'NQ', f), orpVolumeText({ i: 1, dir: -1, size: '+3.4σ', shown: true }, 'NQ', '101.00'), orpPocText('NQ', '100.00')];
  expect(texts[0]).toBe('Opening Range Profile · close above the opening range 105.00 · NQ');
  for (const t of texts) {
    expect(strategyOfText(t)).toBe('Opening Range Profile');
    expect(planFromText(t)).toBeUndefined();
  }
});
