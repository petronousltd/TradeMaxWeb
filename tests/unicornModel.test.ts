import { describe, expect, it } from 'vitest';
import { DAY, HOUR, MIN, TF_MONTH, TF_WEEK } from '../src/core/timeframes';
import { amdEnd, amdSlot } from '../src/indicators/amdModel';
import type { Bar } from '../src/indicators/barTools';
import { deviation, htfBias, pairOf, runUnicornModel, UNI_DEFAULTS, type UniParams, uniProblem } from '../src/indicators/unicornModel';
import { UNI_GROUPS, UNI_UI, uniFormedText, uniStatus, uniTf } from '../src/ui/unicornModelMount';
import { STRATEGIES } from '../src/notify/rules';

const D0 = Date.UTC(2025, 10, 1), at = (t: number) => new Date(t).toUTCString().slice(5, 11);
/** Daily candles through these [day, price] corners; `set` replaces single candles. */
function path(corners: Array<[number, number]>, set: Record<number, [number, number, number, number]> = {}): Bar[] {
  const out: Bar[] = [];
  for (let n = 1; n < corners.length; n++) {
    const [d0, p0] = corners[n - 1], [d1, p1] = corners[n];
    for (let d = d0; d < d1; d++) {
      const o = p0 + ((p1 - p0) * (d - d0)) / (d1 - d0), c = p0 + ((p1 - p0) * (d + 1 - d0)) / (d1 - d0);
      out.push({ t: D0 + d * DAY, o, c, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, v: 1 } as Bar);
    }
  }
  for (const [d, [o, h, l, c]] of Object.entries(set)) out[+d] = { ...out[+d], o, h, l, c };
  return out;
}
// The key candles of the published daily chart with monthly candles (day 0 = 1 November 2025).
const KEY: Record<number, [number, number, number, number]> = {
  48: [22.6, 25.1, 22.15, 24.8], // 19 December: the month's low
  72: [24.4, 25.4, 23.15, 23.8], // 12 January: point 1
  74: [26.5, 26.9, 26.45, 26.55], // 14 January: point 2
  80: [23.75, 23.9, 20.88, 20.94],
  81: [20.94, 21.6, 20.47, 21.5], // 21 January: point 3
  86: [22.2, 25.36, 21.8, 24.9],
  87: [24.9, 30.9, 24.85, 30.8], // 27 January: the break
  88: [30.9, 34.86, 30.78, 34.4],
};
const CORNERS: Array<[number, number]> = [[0, 40], [28, 32], [48, 24], [60, 27.5], [72, 24.4], [74, 26.5], [81, 21], [86, 22.2], [88, 30.9], [90, 33], [114, 26.4], [140, 43]];
const run = (b: Bar[], q: Partial<UniParams> = {}, tf = DAY) => runUnicornModel(b, tf, { ...UNI_DEFAULTS, ...q }, true);
const flip = (b: Bar[]) => b.map((x) => ({ ...x, o: 100 - x.o, h: 100 - x.l, l: 100 - x.h, c: 100 - x.c }));

describe('Unicorn Model engine', () => {
  const b = path(CORNERS, KEY), r = run(b), m = r.models.find((x) => at(b[x.p3].t) === '21 Jan')!;

  it('finds the published example: points, breaker, gap and overlap', () => {
    expect([m.p1, m.p2, m.p3].map((i) => at(b[i].t))).toEqual(['12 Jan', '14 Jan', '21 Jan']);
    expect([m.a, m.b, m.c]).toEqual([23.15, 26.9, 20.47]);
    expect([at(b[m.brk].t), at(b[m.i].t)]).toEqual(['27 Jan', '28 Jan']);
    expect([m.gap.kind, m.gap.lo, m.gap.hi]).toEqual(['FVG', 25.36, 30.78]);
    expect([m.lo, m.hi]).toEqual([25.36, 26.9]);
  });
  it('takes the December low as C1, so the sweep is C2', () => {
    expect([m.sweep.p, m.sweep.label, at(b[m.sweep.from].t)]).toEqual([22.15, 2, '19 Dec']);
  });
  it('measures deviations from point 2 with the body of point 3', () => {
    expect([1, 2, 2.5, 4].map((n) => +deviation(m, n).toFixed(2))).toEqual([32.86, 38.82, 41.8, 50.74]);
    expect(run(b, { anchor: 'wick' }).models.find((x) => x.p3 === m.p3)!.one).toBe(20.47);
  });
  it('orders at the near edge, stops beyond the sweep and reaches the third deviation', () => {
    const t = r.trades.find((x) => x.model === m)!;
    expect(t.entry).toBe(26.9);
    expect(t.stop).toBeLessThan(20.47);
    expect(t.win).toBe(true);
    expect(t.r).toBeCloseTo((t.target - t.entry) / (t.entry - t.stop), 9);
    expect(m.status).toBe('success');
  });
  it('mirrors exactly for bearish models', () => {
    const x = run(flip(b)), q = x.models.find((y) => y.p3 === m.p3)!;
    expect(q.dir).toBe(-1);
    expect([q.p1, q.p2, q.p4, q.i, q.sweep.label, q.status]).toEqual([m.p1, m.p2, m.p4, m.i, m.sweep.label, m.status]);
    expect(q.hi).toBeCloseTo(100 - m.lo, 9);
    expect(q.order!.stop).toBeCloseTo(100 - m.order!.stop, 9);
    expect(x.trades.map((t) => +t.r!.toFixed(6))).toEqual(r.trades.map((t) => +t.r!.toFixed(6)));
  });
  it('forms at the close after the break and never earlier; formed models do not change', () => {
    expect(run(b.slice(0, m.i)).models.some((x) => x.p3 === m.p3)).toBe(false);
    expect(run(b.slice(0, m.i)).trades.some((x) => x.i >= m.i)).toBe(false);
    for (let n = m.i + 1; n <= b.length; n++) {
      const x = run(b.slice(0, n)).models.find((y) => y.p3 === m.p3)!;
      expect([x.i, x.lo, x.hi, x.sweep.p, x.one, x.order?.entry, x.order?.stop, x.order?.target]).toEqual([m.i, m.lo, m.hi, m.sweep.p, m.one, m.order?.entry, m.order?.stop, m.order?.target]);
    }
  });
  it('shows a sweep that waits for its break', () => {
    const q = run(b.slice(0, 84)).forming[0];
    expect([q.dir, q.level, q.sweep.p]).toEqual([1, 26.9, 22.15]);
  });
  it('needs a gap that overlaps the breaker', () => {
    // A slow climb whose wicks overlap leaves no gap.
    const slow = path([...CORNERS.slice(0, 7), [110, 34], [140, 43]], Object.fromEntries(Object.entries(KEY).filter(([d]) => +d < 86))).map((x, i) => (i > 81 ? { ...x, h: x.h + 0.3, l: x.l - 0.3 } : x));
    expect(slow.some((x, i) => i > 82 && x.c > 26.9)).toBe(true);
    expect(run(slow).models.some((x) => x.p3 === m.p3)).toBe(false);
  });
  it('needs the sweep of a higher-timeframe low', () => {
    const none = path(CORNERS, { ...KEY, 48: [22.6, 25.1, 20.1, 24.8] });
    expect(run(none).models.some((x) => x.p3 === m.p3)).toBe(false);
  });
  it('is invalidated when point 3 breaks before the target, a loss of 1R', () => {
    const x = run(path([...CORNERS.slice(0, 10), [114, 18], [120, 17]], KEY)), q = x.models.find((y) => y.p3 === m.p3)!, t = x.trades.find((y) => y.model === q)!;
    expect([q.status, t.win, t.r]).toEqual(['invalid', false, -1]);
  });
  it('lets an order run out, and filters by side', () => {
    const away = path([...CORNERS.slice(0, 10), [260, 37]], KEY), q = run(away).models.find((y) => y.p3 === m.p3)!;
    expect(q.order!.fillI).toBeUndefined();
    expect(new Date(away[q.order!.cancelI!].t).toISOString().slice(0, 10)).toBe('2026-05-01');
    expect(run(b, { bias: 'bear' }).models.every((x) => x.dir === -1)).toBe(true);
  });
  it('never holds two trades at once', () => {
    let s = 7;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647, bars: Bar[] = [];
    for (let i = 0, p = 1000; i < 6000; i++) {
      const o = p, c = p + (rnd() - 0.5) * 6;
      bars.push({ t: D0 + i * 5 * MIN, o, c, h: Math.max(o, c) + rnd() * 2, l: Math.min(o, c) - rnd() * 2, v: 1 } as Bar);
      p = c;
    }
    const x = run(bars, {}, 5 * MIN);
    expect(x.trades.length).toBeGreaterThan(5);
    x.trades.slice(1).forEach((t, n) => expect(t.i).toBeGreaterThanOrEqual(x.trades[n].exitI!));
    for (const q of x.models) expect([q.hi > q.lo, q.p1 < q.p2, q.p2 < q.p3, q.brk < q.i, (q.sweep.p - q.c) * q.dir > 0]).toEqual([true, true, true, true, true]);
  });
});

describe('Unicorn Model timeframes', () => {
  it('pairs the chart as published', () => {
    expect([MIN, 5 * MIN, 15 * MIN, HOUR, 4 * HOUR, DAY, TF_WEEK].map((tf) => uniTf(pairOf(tf)))).toEqual(['15m', '1h', '4h', '1D', '1W', '1M', '3M']);
    expect(uniTf(pairOf(10 * MIN))).toBe('4h');
    expect(uniProblem(HOUR, 2 * HOUR)).not.toBe('');
  });
  it('cuts candles of several weeks or months at calendar edges', () => {
    const t = Date.UTC(2026, 4, 20, 13), iso = (v: number) => new Date(v).toISOString().slice(0, 10);
    expect(iso(amdSlot(t, 3 * TF_MONTH, 'utc', true))).toBe('2026-04-01');
    expect(iso(amdEnd(t, 3 * TF_MONTH, 'utc', true))).toBe('2026-07-01');
    const w = amdSlot(t, 2 * TF_WEEK, 'utc', true);
    expect(new Date(w).getUTCDay()).toBe(1);
    expect(amdEnd(t, 2 * TF_WEEK, 'utc', true) - w).toBe(2 * TF_WEEK);
    expect(amdEnd(Date.UTC(2026, 4, 20, 20), 9 * HOUR, 'utc', true)).toBe(Date.UTC(2026, 4, 21));
  });
  it('reads the bias from the last finished candle', () => {
    const k = (o: number, h: number, l: number, c: number, closed = true) => ({ o, h, l, c, closed, cut: false }) as never;
    expect(htfBias([k(5, 10, 0, 5), k(5, 12, 4, 11)])).toBe(1);
    expect(htfBias([k(5, 10, 0, 5), k(5, 9, -1, 6)])).toBe(1);
    expect(htfBias([k(5, 10, 0, 5), k(5, 9, 1, 6)])).toBe(0);
  });
});

describe('Unicorn Model texts and settings', () => {
  it('has every setting once, and alert texts the rules recognise', () => {
    const keys = UNI_GROUPS.flatMap(([, f]) => f.map((x) => x.k));
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.keys(UNI_UI).filter((k) => k !== 'enabled' && !keys.includes(k as never))).toEqual([]);
    const b = path(CORNERS, KEY), m = run(b).models.find((x) => x.c === 20.47)!, text = uniFormedText(m, 'X', (v) => v.toFixed(2));
    expect(STRATEGIES.find((s) => s.match.test(text))?.name).toBe('Unicorn Model');
    expect(text).toContain('26.90');
    expect(uniStatus(m)[0]).toBe('Success');
  });
});
