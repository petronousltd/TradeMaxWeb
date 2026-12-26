import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import { findJaws, MAP_DEFAULTS, type MapParams, mapRows, mapsAt, mapSignal, mapState, pocRows, profileMap, runProfileMap } from '../src/indicators/profileMap';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { loadTool } from '../src/ui/chartTool';
import { MAP_GROUPS, MAP_UI, mapEntryText, mapExitText, mapValueText, mapWords, rowColour } from '../src/ui/profileMapMount';

const M = 60_000;
const bar = (i: number, o: number, h: number, l: number, c: number, v = 100): Bar => ({ t: i * 30 * M, o, h, l, c, v });
const f = (v: number) => v.toFixed(2);
/** 51 bars: 24 around 110, a fast fall, 24 around 90; the last one closes at 90. */
const two = (last: Bar[] = []): Bar[] => [
  ...Array.from({ length: 24 }, (_, i) => bar(i, 110, 112, 108, 110)), bar(24, 110, 110, 100, 100), bar(25, 100, 100, 90, 90), bar(26, 90, 91, 89, 90),
  ...Array.from({ length: 24 }, (_, i) => bar(27 + i, 90, 92, 88, 90)), ...last,
];
const p = (o: Partial<MapParams> = {}): MapParams => ({ ...MAP_DEFAULTS, on2: false, on3: false, ...o });
/** Random walk with a fixed seed. */
const walk = (n: number, seed = 7): Bar[] => {
  let s = seed, c = 1000;
  const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
  return Array.from({ length: n }, (_, i) => {
    const o = c, k = rnd() < 0.06 ? 14 : 3;
    c = o + (rnd() - 0.5) * k;
    return bar(i, o, Math.max(o, c) + rnd() * 1.5, Math.min(o, c) - rnd() * 1.5, c, 50 + rnd() * 100);
  });
};

describe('Profile Map: maps', () => {
  it('spreads volume evenly over each candle and keeps all of it', () => {
    const m = mapRows([bar(0, 0, 10, 0, 5, 100), bar(1, 0, 5, 0, 5, 50), bar(2, 5, 5, 5, 5, 7)], 0, 2, 10)!;
    expect(m.rows.slice(0, 4)).toEqual([20, 20, 20, 20]);
    expect(m.rows[9]).toBeCloseTo(10, 9);
    expect(m.rows.reduce((a, v) => a + v, 0)).toBeCloseTo(157, 9);
    // Without any volume each candle counts the same.
    expect(mapRows([bar(0, 0, 10, 0, 5, 0), bar(1, 0, 10, 0, 5, 0)], 0, 1, 10)!.rows[3]).toBeCloseTo(0.2, 9);
    expect(mapRows([bar(0, 5, 5, 5, 5)], 0, 0, 10)).toBeUndefined();
  });
  it('covers bar start to bar stop, both included, and rolls with every bar', () => {
    const b = walk(300);
    expect(mapsAt(b, 299, { ...MAP_DEFAULTS, on4: true, on5: true }).map((m) => [m.slot, m.from, m.to])).toEqual([[1, 249, 299], [2, 199, 248], [3, 149, 198], [4, 99, 148], [5, 49, 98]]);
    expect(mapsAt(b, 298, MAP_DEFAULTS)[0]).toMatchObject({ from: 248, to: 298 });
    // Too little history: the map is left out, never cut short.
    expect(mapsAt(b.slice(0, 120), 119, MAP_DEFAULTS).map((m) => m.slot)).toEqual([1, 2]);
    // Start below stop: the same map, painted from the right.
    expect(mapsAt(b, 299, p({ start1: 0, stop1: 50 }))[0]).toEqual({ ...mapsAt(b, 299, p())[0], flip: true });
  });
  it('one POC and value area per cluster', () => {
    const m = profileMap(two(), 0, 50, 48, MAP_DEFAULTS)!;
    expect(m.clusters).toHaveLength(2);
    const [lo, hi] = m.clusters;
    expect(lo.val).toBeGreaterThanOrEqual(88);
    expect(lo.vah).toBeLessThanOrEqual(92.01);
    expect(hi.val).toBeGreaterThanOrEqual(107.9);
    expect(hi.vah).toBeLessThanOrEqual(112);
    expect(lo.at).toBeGreaterThan(hi.at);
    expect(profileMap(two(), 0, 23, 48, MAP_DEFAULTS)!.clusters).toHaveLength(1);
  });
  it('a further POC needs enough volume and a dip; a small dip inside the main value area does not split it', () => {
    const q = MAP_DEFAULTS;
    // The second peak lies outside the main value area.
    const far = [2, 60, 62, 60, 30, 30, 30, 90, 95, 100, 95, 95, 90, 90, 5];
    expect(pocRows(far, q)).toEqual([9, 2]);
    expect(pocRows(far, { ...q, peak: 65 })).toEqual([9]);
    expect(pocRows(far, { ...q, dip: 40 })).toEqual([9]);
    const near = [5, 10, 95, 95, 95, 58, 58, 58, 100, 100, 100, 10, 5];
    expect(pocRows(near, { ...q, va: 90 })).toEqual([8]);
    expect(pocRows(near, { ...q, va: 90, deep: 70 })).toEqual([8, 2]);
    // With a smaller value area the same peak lies outside it.
    expect(pocRows(near, q)).toEqual([8, 2]);
  });
  it('red inside value, purple to blue outside', () => {
    const m = profileMap(two(), 0, 50, 48, MAP_DEFAULTS)!, at = (v: number) => Math.floor((v - m.lo) / m.step);
    const rgb = (r: number) => rowColour(m, r, MAP_UI).match(/\d+/g)!.map(Number);
    expect(rgb(at(90))[0]).toBeGreaterThan(200);
    expect(rgb(at(100))).toEqual([26, 26, 255]);
  });
});

describe('Profile Map: jaws', () => {
  const m = profileMap(two(), 0, 50, 50, MAP_DEFAULTS)!, [lo, hi] = m.clusters;
  it('needs a wide and thin gap', () => {
    expect(findJaws(m, MAP_DEFAULTS)).toHaveLength(1);
    expect(findJaws(m, { gap: 80, thin: 45 })).toHaveLength(0);
    expect(findJaws(m, { gap: 25, thin: 1 })).toHaveLength(0);
  });
  it('long out of the lower value area: stop below it, target half the gap', () => {
    const b = two([bar(51, 90, 94, 90, 93.5)]), t = mapSignal(m, b, 51, p())!;
    expect(t).toMatchObject({ kind: 'jaws', dir: 1, entry: 93.5 });
    expect(t.stop).toBeCloseTo(lo.val - m.step, 9);
    expect(t.target).toBeCloseTo((lo.vah + hi.val) / 2, 9);
    const u = mapSignal(m, b, 51, p({ stopAt: 'poc', target: 'edge' }))!;
    expect(u.stop).toBeCloseTo(lo.poc - m.step, 9);
    expect(u.target).toBeCloseTo(hi.val - m.step, 9);
    expect(mapSignal(m, b, 51, p({ minRr: 5 }))).toBeUndefined();
    expect(mapSignal(m, b, 51, p({ jaws: false }))).toBeUndefined();
  });
  it('no trade without a close in the gap, or from outside the value area, or past the target', () => {
    const one = (x: Bar, was = 90) => mapSignal(m, [...two().slice(0, 50), bar(50, 90, 92, 88, was), x], 51, p());
    expect(one(bar(51, 90, 95, 89, 91))).toBeUndefined();
    expect(one(bar(51, 95, 96, 94, 95), 95)).toBeUndefined();
    expect(one(bar(51, 90, 104, 90, 103))).toBeUndefined();
    expect(one(bar(51, 90, 91, 85, 86))).toBeUndefined();
  });
  it('short out of the upper value area', () => {
    const t = mapSignal(m, [...two().slice(0, 50), bar(50, 110, 111, 109, 110), bar(51, 110, 110, 106, 106.5)], 51, p())!;
    expect(t.dir).toBe(-1);
    expect(t.stop).toBeCloseTo(hi.vah + m.step, 9);
    expect(t.target).toBeCloseTo((lo.vah + hi.val) / 2, 9);
  });
  it('runs to the target, to the stop, and on a moved stop', () => {
    const go = (rest: Bar[], o: Partial<MapParams> = {}) => runProfileMap(two([bar(51, 90, 94, 90, 93.5), ...rest]), p({ lines1: 50, ...o })).trades[0];
    const win = go([bar(52, 93.5, 101, 93, 100)]);
    expect(win).toMatchObject({ i: 51, exitI: 52, win: true });
    expect(win.r).toBeCloseTo((win.target - 93.5) / (93.5 - win.stop), 9);
    expect(go([bar(52, 93.5, 101, 80, 90)])).toMatchObject({ exitI: 52, win: false, r: -1 });
    const moved = go([bar(52, 93.5, 98, 93, 97.5), bar(53, 97.5, 98, 90, 91)], { trail: true, target: 'edge' });
    expect(moved).toMatchObject({ movedI: 52, exitI: 53, win: false });
    expect(moved.moved).toBeCloseTo(moved.edge - m.step, 6);
    expect(moved.r!).toBeGreaterThan(-1);
    expect(go([]).exitI).toBeUndefined();
  });
});

it('Profile Map: range turns at an edge, only when switched on', () => {
  const m = profileMap(two(), 0, 50, 50, MAP_DEFAULTS)!, lo = m.clusters[0], b = two([bar(51, 90, 90.5, lo.val - 0.2, 90.2)]);
  expect(mapSignal(m, b, 51, p())).toBeUndefined();
  const t = mapSignal(m, b, 51, p({ range: true, rangeTo: 'edge' }))!;
  expect(t).toMatchObject({ kind: 'range', dir: 1, entry: 90.2 });
  expect(t.stop).toBeCloseTo(lo.val - 0.2 - m.step, 9);
  expect(t.target).toBeCloseTo(lo.vah, 9);
});

it('Profile Map: never repaints, one trade at a time', () => {
  const b = walk(900), q = p({ range: true }), all = runProfileMap(b, q).trades;
  expect(all.length).toBeGreaterThan(10);
  all.forEach((t, k) => k && expect(t.i).toBeGreaterThanOrEqual(all[k - 1].exitI!));
  for (const n of [200, 431, 700]) {
    const cut = runProfileMap(b.slice(0, n), q).trades;
    expect(cut.filter((t) => t.exitI !== undefined)).toEqual(all.filter((t) => t.exitI !== undefined && t.exitI < n));
    expect(cut.map((t) => [t.i, t.stop, t.target])).toEqual(all.filter((t) => t.i < n).map((t) => [t.i, t.stop, t.target]));
  }
});

it('Profile Map: state and words', () => {
  const s = (last: Bar[] = []) => {
    const b = two(last);
    return mapState(runProfileMap(b, p()), b[b.length - 1].c, p())!;
  };
  expect(s()).toMatchObject({ where: 'inside', build: -1, trend: 0 });
  expect(mapWords(s(), f)).toMatch(/^jaws: a close above 9\d\.\d\d opens the gap to 10\d\.\d\d$/);
  // Three maps, each lower than the one before.
  const down = Array.from({ length: 160 }, (_, i) => bar(i, 200 - i * 0.5, 201 - i * 0.5, 199 - i * 0.5, 200 - i * 0.5));
  expect(mapState(runProfileMap(down, MAP_DEFAULTS), 120, MAP_DEFAULTS)).toMatchObject({ trend: -1, overlap: false });
  expect(mapState(runProfileMap(two().slice(0, 20), p()), 110, p())).toBeUndefined();
});

it('Profile Map: alert texts route and carry the plan; damaged settings fall back', () => {
  const t = runProfileMap(two([bar(51, 90, 94, 90, 93.5), bar(52, 93.5, 101, 93, 100)]), p()).trades[0], text = mapEntryText(t, 'GC', f);
  expect(strategyOfText(text)).toBe('Profile Map');
  expect(planFromText(text)).toMatchObject({ entry: 93.5 });
  expect(mapExitText(t, 'GC', f)).toMatch(/^Profile Map · long closed \(target\) · GC \+/);
  expect(strategyOfText(mapValueText(true, 92, 'GC', f))).toBe('Profile Map');
  expect(loadTool('{"enabled":true,"lines1":9999,"start1":-4,"stopAt":"x","cHigh":"red"}', MAP_UI, MAP_GROUPS)).toEqual({ ...MAP_UI, enabled: true, lines1: 200, start1: 0 });
});
