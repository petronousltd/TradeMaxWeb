import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import { OTE_STD_DEFAULTS, type OteStdParams, oteStdProblem, oteStdState, oteZone, runOteStdDev } from '../src/indicators/oteStdDev';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { loadTool } from '../src/ui/chartTool';
import { OTE_STD_GROUPS, OTE_STD_UI, oteLegText, oteStdText } from '../src/ui/oteStdDevMount';

const M5 = 300_000;
/** 09:30 New York on Tuesday 8 December 2026. */
const OPEN = Date.UTC(2026, 11, 8, 14, 30);
type C = [o: number, h: number, l: number, c: number];
const run = (b: Bar[], p: Partial<OteStdParams> = {}) => runOteStdDev(b, { ...OTE_STD_DEFAULTS, ...p });
/** 20 quiet bars before the open, a first hour between 100 and 120, then `after`. */
const day = (after: C[], t0 = OPEN): Bar[] => {
  const quiet: C[] = Array.from({ length: 20 }, () => [110, 112, 108, 110]);
  const hour: C[] = Array.from({ length: 12 }, (_, k) => [110, k === 3 ? 120 : 112, k === 6 ? 100 : 108, 110]);
  return [...quiet, ...hour, ...after].map(([o, h, l, c], k) => ({ t: t0 + (k - 20) * M5, o, h, l, c, v: 1 }));
};
const UP: C[] = [[110, 113, 110, 113], [113, 117, 113, 117]];
// Zone for longs: 104.2 to 107.6.
const BACK: C[] = [[117, 117, 111, 111], [111, 111, 107, 107.5]];
const REACT: C = [105.5, 107.5, 104.5, 107.2];

describe('OTE StdDev', () => {
  it('locks the first hour and places both zones', () => {
    const r = run(day(UP)), d = r.days[0];
    expect(d).toMatchObject({ from: 20, lock: 32, hi: 120, lo: 100, over: false, wait: 1 });
    expect(d.legs).toEqual([{ i: 33, dir: 1 }]);
    const l = oteZone(d, 1, OTE_STD_DEFAULTS), s = oteZone(d, -1, OTE_STD_DEFAULTS);
    [l.lo, l.mid, l.hi, s.lo, s.mid, s.hi].forEach((v, k) => expect(v).toBeCloseTo([104.2, 105.9, 107.6, 112.4, 114.1, 115.8][k], 9));
    expect(oteStdState(day(UP), r)).toMatchObject({ dir: 1, text: 'waits for the long zone', side: 'Premium' });
    expect(oteStdState(day([]), run(day([]))).text).toBe('range is building');
  });
  it('enters on the reaction, stop beyond the range, targets in R', () => {
    const b = day([...UP, ...BACK, REACT]), r = run(b);
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0], risk = t.entry - t.stop;
    expect(t).toMatchObject({ i: 36, dir: 1, entry: 107.2 });
    expect(t.stop).toBeLessThan(100);
    expect(t.stop).toBeGreaterThan(98.5);
    t.targets.forEach((v, k) => expect(v).toBeCloseTo(107.2 + risk * (k + 1), 9));
    expect(t.target).toBe(t.targets[1]);
    expect(run(b, { exit: 3 }).trades[0].target).toBe(t.targets[2]);
    expect(r.days[0].wait).toBe(0);
  });
  it('mirrors for shorts', () => {
    const b = day([...UP, ...BACK, REACT]).map((x) => ({ ...x, o: 220 - x.o, h: 220 - x.l, l: 220 - x.h, c: 220 - x.c }));
    expect(run(b).trades[0]).toMatchObject({ i: 36, dir: -1, entry: 112.8 });
  });
  it('no entry without displacement, without a reaction, or after a close beyond the range', () => {
    const slow: C[] = [[110, 111, 109, 109.5], [109.5, 110, 107, 107.5]];
    expect(run(day([...slow, REACT])).trades).toEqual([]);
    expect(run(day([...UP, ...BACK, [107, 107.2, 104.5, 104.6]])).trades).toEqual([]);
    const lost = run(day([...UP, ...BACK, [107, 107, 98, 99], REACT]));
    expect(lost.trades).toEqual([]);
    expect(lost.days[0].legs).toEqual([{ i: 33, dir: 1 }, { i: 36, dir: -1 }]);
  });
  it('closes at the session end and skips weekends', () => {
    const calm: C[] = Array.from({ length: 90 }, () => [107.2, 108, 106.5, 107.2]);
    const list = [...UP, ...BACK, REACT, ...calm];
    const r = run(day(list)), t = r.trades[0];
    expect(t.timed).toBe(true);
    expect(new Date(day(list)[t.exitI!].t).toISOString().slice(11, 16)).toBe('20:55');
    expect(r.days[0].over).toBe(true);
    const sat = day(list, OPEN + 4 * 86_400_000);
    expect(run(sat).days).toEqual([]);
    expect(run(sat, { weekdays: false }).trades).toHaveLength(1);
  });
  it('says when the settings cannot work', () => {
    const q = (p: Partial<OteStdParams>, tf = M5) => oteStdProblem({ ...OTE_STD_DEFAULTS, ...p }, tf);
    expect([q({}), q({}, 4 * M5)]).toEqual([undefined, undefined]);
    for (const x of [q({}, 6 * M5), q({ range: '1030-0930' }), q({ end: '1000' }), q({ near: 80 })]) expect(x).toBeTruthy();
  });
  it('never repaints', () => {
    let s = 9, p = 1000;
    const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const b = Array.from({ length: 6000 }, (_, i): Bar => {
      const o = p, c = o + (rnd() - 0.5) * 4;
      p = c;
      return { t: OPEN + i * M5, o, h: Math.max(o, c) + rnd(), l: Math.min(o, c) - rnd(), c, v: 1 };
    });
    const all = run(b), key = (r: typeof all, n: number) => r.trades.filter((t) => t.i < n).map((t) => [t.i, t.dir, t.entry, t.stop, t.target]);
    expect(all.trades.length).toBeGreaterThan(4);
    // Cut in the middle of sessions and right after entries.
    for (const n of [1500, 3210, ...all.trades.slice(0, 4).map((t) => t.i + 1)]) expect(key(run(b.slice(0, n)), n)).toEqual(key(all, n));
  });
  it('settings and alerts', () => {
    expect(OTE_STD_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(OTE_STD_UI).filter((k) => k !== 'enabled').sort());
    expect(loadTool(JSON.stringify(OTE_STD_UI), OTE_STD_UI, OTE_STD_GROUPS)).toEqual(OTE_STD_UI);
    const text = oteStdText({ i: 1, dir: -1, entry: 100, stop: 102, target: 96, targets: [98, 96, 94] }, 'NQ', String);
    expect(strategyOfText(text)).toBe('OTE StdDev');
    expect(planFromText(text)).toMatchObject({ entry: 100, stop: 102, target: 96 });
    expect(strategyOfText(oteLegText(1, 'NQ', '100'))).toBe('OTE StdDev');
  });
});
