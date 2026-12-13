import { describe, expect, it } from 'vitest';
import { RestingLiquidity, restingColor } from '../src/indicators/restingLiquidity';

const H = 3_600_000;
/** A book around 5000 with 10 contracts per tick, plus extra size at the given prices. */
const book = (extra: Record<number, number>): Array<[number, number]> => {
  const out: Array<[number, number]> = [];
  for (let i = -40; i <= 40; i++) {
    const p = 5000 + i * 0.25;
    out.push([p, 10 + (extra[p] ?? 0)]);
  }
  return out;
};

describe('resting liquidity (age-weighted)', () => {
  it('shows a large bin only after it has rested the minimum time, and it heats up with age', () => {
    const e = new RestingLiquidity({ binSize: 1, sampleMs: 0, histMs: 60_000, minAgeMs: 6 * H });
    const t0 = Date.UTC(2026, 11, 12);
    for (let t = 0; t <= 5 * H; t += 60_000) e.onSample(t0 + t, book({ 5005: 200 }));
    expect(e.levels()).toEqual([]);
    for (let t = 5 * H; t <= 7 * H; t += 60_000) e.onSample(t0 + t, book({ 5005: 200 }));
    const a = e.levels();
    expect(a).toHaveLength(1);
    expect(a[0].lo).toBe(5005);
    for (let t = 7 * H; t <= 12 * H; t += 60_000) e.onSample(t0 + t, book({ 5005: 200 }));
    expect(e.levels()[0].heat).toBeGreaterThan(a[0].heat);
  });
  it('an order moving a tick or two inside the 1-point bin keeps its timer', () => {
    const e = new RestingLiquidity({ binSize: 1, sampleMs: 0, minAgeMs: 2 * H });
    const t0 = 0;
    for (let t = 0; t <= 3 * H; t += 60_000) e.onSample(t0 + t, book({ [5005 + ((t / 60_000) % 4) * 0.25]: 200 }));
    expect(e.levels()[0]?.lo).toBe(5005);
  });
  it('average-size bins are excluded, a short dip is forgiven, a long one resets', () => {
    const e = new RestingLiquidity({ binSize: 1, sampleMs: 0, minAgeMs: H, graceMs: 5 * 60_000 });
    for (let t = 0; t <= 2 * H; t += 60_000) e.onSample(t, book(t > H && t <= H + 3 * 60_000 ? {} : { 4995: 300 }));
    expect(e.levels().map((l) => l.lo)).toEqual([4995]);
    for (let t = 2 * H + 60_000; t <= 2 * H + 20 * 60_000; t += 60_000) e.onSample(t, book({}));
    expect(e.levels()).toEqual([]);
  });
  it('survives a snapshot / restore', () => {
    const e = new RestingLiquidity({ binSize: 1, sampleMs: 0, minAgeMs: H });
    for (let t = 0; t <= 2 * H; t += 60_000) e.onSample(t, book({ 5008: 100 }));
    const f = new RestingLiquidity({ binSize: 1, sampleMs: 0, minAgeMs: H });
    f.restore(JSON.parse(JSON.stringify(e.snapshot())));
    expect(f.levels()[0].lo).toBe(5008);
  });
  it('palette goes from transparent-ish blue to solid red', () => {
    expect(restingColor(0)).toBe('rgba(0,70,150,0.060)');
    expect(restingColor(1)).toBe('rgba(235,35,20,0.970)');
  });
});

describe('resting liquidity: building levels', () => {
  it('shows large levels before minAge in cold colours only when showBuilding is on', () => {
    const mk = (showBuilding: boolean) => new RestingLiquidity({ binSize: 1, minAgeMs: 3_600_000, sampleMs: 0, showBuilding });
    const book = (): Array<[number, number]> => [[4990, 1], [4995, 50], [5000, 1], [5001, 1], [5002, 1], [5010, 1]];
    for (const on of [false, true]) {
      const e = mk(on);
      for (let t = 0; t <= 600_000; t += 60_000) e.onSample(t, book());
      const lv = e.levels();
      if (!on) expect(lv).toHaveLength(0);
      else {
        expect(lv).toHaveLength(1);
        expect(lv[0].building).toBe(true);
        expect(lv[0].lo).toBe(4995);
        expect(lv[0].heat).toBeGreaterThan(0.1);
        expect(lv[0].heat).toBeLessThanOrEqual(0.32);
      }
    }
  });
});
