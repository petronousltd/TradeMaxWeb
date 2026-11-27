import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BtTrade } from '../src/report/metrics';
import { applyCombo, autoValues, combos, paramSearchSteps, paramWalkForward, rankParamRows, refineAxes, type ParamAxis, type ParamResult } from '../src/report/paramOpt';
import type { ReportStrategy } from '../src/report/strategies';

const mem = new Map<string, string>();
beforeAll(() => {
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
  };
});
afterAll(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
});

const KEY = 'test.paramOpt';
const axis = (values: unknown[], k = 'len', extra: Partial<ParamAxis> = {}): ParamAxis => ({ label: k, values, target: { kind: 'store', key: KEY, path: '', k }, ...extra });
const DAY = 86_400_000;
/** A fake strategy: one trade a day; R depends on the saved `len` (best at 10) — read from storage like a real one. */
const fake = (): ReportStrategy => {
  const reads: number[] = [];
  const st = {
    id: 'fake',
    name: 'Fake',
    run: () => {
      const len = Number((JSON.parse(localStorage.getItem(KEY) ?? '{}') as { len?: number }).len ?? 14);
      reads.push(len);
      const out: BtTrade[] = [];
      for (let d = 0; d < 100; d++) out.push({ symbol: 'X', venue: 'V', dir: 1, entry: 1, sl: 0, tp: 2, r: 1 - Math.abs(len - 10) / 5 + (d % 3 === 0 ? -0.5 : 0.25), how: 'target', tFill: d * DAY, tExit: d * DAY + 1 });
      return out;
    },
    reads,
  };
  return st as unknown as ReportStrategy & { reads: number[] };
};
const runAll = (st: ReportStrategy, axes: ParamAxis[], current: unknown[], max = 300): ParamResult => {
  const g = paramSearchSteps(st, axes, [{ bars: [], symbol: 'X', venue: 'V', tf: 60_000 }], { from: 0, to: 100 * DAY, current, max });
  for (;;) {
    const x = g.next();
    if (x.done) return x.value;
  }
};

describe('parameter optimizer', () => {
  it('applies a combination for the run only and restores storage exactly', () => {
    mem.set(KEY, JSON.stringify({ len: 14, other: 'keep' }));
    const restore = applyCombo([axis([8])], [8]);
    expect(JSON.parse(mem.get(KEY)!)).toEqual({ len: 8, other: 'keep' });
    restore();
    expect(JSON.parse(mem.get(KEY)!)).toEqual({ len: 14, other: 'keep' });
    mem.delete(KEY);
    applyCombo([axis([8])], [8])();
    expect(mem.has(KEY)).toBe(false);
  });

  it('auto ranges: around the current value, inside limits, on the step; switches and choices', () => {
    expect(autoValues({ label: '', target: axis([]).target, type: 'num', cur: 14, min: 2, max: 50, step: 1 })).toEqual([7, 11, 14, 18, 21]);
    const v = autoValues({ label: '', target: axis([]).target, type: 'num', cur: 2, min: 1, max: 3, step: 0.5 });
    expect(v.every((x) => (x as number) >= 1 && (x as number) <= 3 && ((x as number) * 2) % 1 === 0)).toBe(true);
    expect(autoValues({ label: '', target: axis([]).target, type: 'bool', cur: true })).toEqual([true, false]);
    expect(autoValues({ label: '', target: axis([]).target, type: 'select', cur: 'b', opts: ['a', 'b', 'c'] })).toEqual(['b', 'a', 'c']);
  });

  it('combinations: current first, full grid when small, deterministic sample when large', () => {
    const g = combos([axis([1, 2, 3]), axis([true, false], 'x')], 100, [2, true]);
    expect(g.space).toBe(6);
    expect(g.list[0]).toEqual([2, true]);
    expect(g.list.length).toBe(6);
    const big = [axis(Array.from({ length: 20 }, (_, i) => i)), axis(Array.from({ length: 20 }, (_, i) => i), 'b')];
    const a = combos(big, 50, [0, 0]);
    expect(a.list.length).toBe(50);
    expect(combos(big, 50, [0, 0]).list).toEqual(a.list);
  });

  it('finds the best value, ranks on in-sample only, leaves storage as it was', () => {
    mem.set(KEY, JSON.stringify({ len: 14 }));
    const st = fake();
    const res = runAll(st, [axis([6, 8, 10, 12, 14])], [14]);
    expect(res.tested).toBe(5);
    const rows = rankParamRows(res, 'expectancy', 5);
    expect(rows[0].values).toEqual([10]);
    expect(rows.find((r) => r.current)!.values).toEqual([14]);
    // in-sample = first 70 % of the period
    expect(rows[0].is.n).toBe(70);
    expect(rows[0].oos.n).toBe(30);
    expect(JSON.parse(mem.get(KEY)!)).toEqual({ len: 14 });
    // walk-forward re-picks 10 and beats keeping 14
    const wf = paramWalkForward(res, 'expectancy', 5, 4);
    expect(wf.wfMean).toBeGreaterThan(wf.currentMean);
  });

  it('coarse → fine: neighbours of the best on the input step and inside its limits', () => {
    mem.set(KEY, JSON.stringify({ len: 14 }));
    const res = runAll(fake(), [axis([6, 10, 14], 'len', { step: 1, min: 6, max: 14 })], [14]);
    const ax = refineAxes(res, 'expectancy', 5, 1);
    expect(ax[0].values).toEqual([10, 8, 12]);
    const res2 = runAll(fake(), [axis([1, 2], 'len', { step: 1, min: 1, max: 2 })], [1]);
    for (const v of refineAxes(res2, 'expectancy', 5)[0].values) expect(Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 2).toBe(true);
  });
});
