import { describe, expect, it } from 'vitest';
import type { ExpBar } from '../src/indicators/expansion';
import { alignOf, htfBiasAt, htfReads, splitByBias, type Bias } from '../src/indicators/htfContext';

const H = 3_600_000;
/** Hourly bars: a rising zig-zag (higher highs and higher lows). */
function trend(n: number, step: number, t0 = Date.UTC(2026, 0, 1)): ExpBar[] {
  const out: ExpBar[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const wave = Math.sin(i / 3) * 0.8;
    const o = p;
    p += step + wave * 0.3;
    out.push({ t: t0 + i * H, o, h: Math.max(o, p) + 0.2, l: Math.min(o, p) - 0.2, c: p, v: 1 });
  }
  return out;
}

describe('htfContext', () => {
  it('a steady uptrend reads bullish with swing levels', () => {
    const bars = trend(1500, 0.1);
    const now = bars[bars.length - 1].t + 2 * H;
    const c = htfReads(bars, H, {}, now);
    expect(c.reads.map((r) => r.tf)).toEqual(['1D', '4H', '1H']);
    expect(c.td.bias).toBe('bullish');
    expect(c.levels.some((l) => l.tf === '1H') && c.levels.every((l) => ['1D', '4H', '1H'].includes(l.tf))).toBe(true);
  });

  it('the past bias does not change when later bars are added (no look-ahead)', () => {
    const up = trend(1500, 0.1);
    const crash = up.concat(trend(600, -0.4, up[up.length - 1].t + H).map((b) => ({ ...b, o: b.o + 50, h: b.h + 50, l: b.l + 50, c: b.c + 50 })));
    const a = htfBiasAt(up, H);
    const b = htfBiasAt(crash, H);
    expect(a.tfs).toEqual(['1D', '4H']);
    for (const t of [up[800].t, up[1200].t, up[1499].t]) expect(b.at(t)).toBe(a.at(t));
    expect(a.at(up[1499].t)).toBe('bullish');
  });

  it('too little history gives no bias', () => {
    const short = trend(100, 0.1);
    const b = htfBiasAt(short, H);
    expect(b.tfs.length).toBeLessThan(2);
    expect(b.at(short[99].t)).toBe('neutral');
  });

  it('splits a record into with / against / neutral', () => {
    const at = (t: number): Bias => (t < 10 ? 'bullish' : t < 20 ? 'bearish' : 'neutral');
    const s = splitByBias(
      [
        { t: 1, side: 1, net: 5 },
        { t: 2, side: -1, net: -3 },
        { t: 15, side: -1, net: 2 },
        { t: 25, side: 1, net: -1 },
      ],
      at,
    );
    expect(s.with).toEqual({ n: 2, hit: 1, avg: 3.5 });
    expect(s.against).toEqual({ n: 1, hit: 0, avg: -3 });
    expect(s.neutral.n).toBe(1);
    expect(alignOf('neutral', 1)).toBe('neutral');
  });
});
