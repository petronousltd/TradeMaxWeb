import { describe, expect, it } from 'vitest';
import { detectRanges, edgeFlow, vhf, type RdBar } from '../src/indicators/rangeDetector';

const M = 60_000;
/** Trend up from 100 for `up` bars, a range 119–121 for `flat` bars, then a breakout up. */
function series(up = 60, flat = 60, after = 10): RdBar[] {
  const out: RdBar[] = [];
  let p = 100;
  let t = 0;
  for (let k = 0; k < up; k++) {
    const o = p;
    p += 0.33;
    out.push({ t: (t += M), o, h: p + 0.05, l: o - 0.05, c: p });
  }
  // Range: oscillate between 119.2 and 120.8 with a 6-bar cycle.
  const wave = [119.4, 119.9, 120.4, 120.7, 120.2, 119.6];
  for (let k = 0; k < flat; k++) {
    const c = wave[k % wave.length];
    const o = out[out.length - 1].c;
    out.push({ t: (t += M), o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c });
  }
  p = out[out.length - 1].c;
  for (let k = 0; k < after; k++) {
    const o = p;
    p += 0.8;
    out.push({ t: (t += M), o, h: p + 0.05, l: o - 0.05, c: p });
  }
  return out;
}

describe('Range Detector', () => {
  it('finds the range, its start and end points and the breakout', () => {
    const bars = series();
    const r = detectRanges(bars);
    expect(r.boxes.length).toBeGreaterThanOrEqual(1);
    const b = r.boxes.find((x) => x.lo > 118 && x.hi < 122)!;
    expect(b).toBeDefined();
    // Start near bar 60 (where the trend stopped), well before the confirming bar.
    expect(b.startI).toBeGreaterThanOrEqual(57);
    expect(b.startI).toBeLessThanOrEqual(66);
    expect(b.startI).toBeLessThan(b.confirmI);
    // Ends on the last range bar, broken upward by the rally.
    expect(b.active).toBe(false);
    expect(b.end).toBe('breakUp');
    expect(b.endI).toBeGreaterThanOrEqual(118);
    expect(b.endI).toBeLessThanOrEqual(120);
    const br = b.signals.find((s) => s.kind === 'breakUp')!;
    expect(br.i).toBe(b.endI + 1);
    expect(br.t1).toBeCloseTo(b.hi + (b.hi - b.lo));
    expect(b.stats.touchesHigh).toBeGreaterThanOrEqual(2);
    expect(b.stats.touchesLow).toBeGreaterThanOrEqual(2);
    expect(b.stats.midCrosses).toBeGreaterThanOrEqual(3);
    expect(b.quality).toBeGreaterThan(40);
    // No range is reported inside the steady trend.
    expect(r.boxes.every((x) => x.endI < 20 || x.startI >= 50)).toBe(true);
  });

  it('is causal: a range is not seen before its confirming bar', () => {
    const bars = series();
    const full = detectRanges(bars).boxes.find((x) => x.lo > 118)!;
    const cut = detectRanges(bars.slice(0, full.confirmI)).boxes.filter((x) => x.lo > 118);
    expect(cut.length).toBe(0);
    const live = detectRanges(bars.slice(0, full.confirmI + 5)).boxes.find((x) => x.lo > 118)!;
    expect(live.active).toBe(true);
    expect(live.startI).toBe(full.startI);
  });

  it('flags range fades with a stop outside the box and the middle as target', () => {
    const r = detectRanges(series());
    const b = r.boxes.find((x) => x.lo > 118)!;
    const fades = b.signals.filter((s) => s.kind === 'fadeLong' || s.kind === 'fadeShort');
    expect(fades.length).toBeGreaterThan(0);
    for (const f of fades) {
      expect(f.t1).toBeCloseTo(b.mid);
      if (f.kind === 'fadeLong') expect(f.stop!).toBeLessThan(b.lo);
      else expect(f.stop!).toBeGreaterThan(b.hi);
    }
  });

  it('VHF is high in a trend and low in a range', () => {
    const c = series().map((b) => b.c);
    const v = vhf(c, 28);
    expect(v[55]).toBeGreaterThan(0.9);
    expect(v[115]).toBeLessThan(0.35);
  });

  it('edgeFlow marks stops absorbed by an iceberg at the range high', () => {
    const box = { hi: 121, lo: 119, startT: 0, endT: 10 * M, active: false };
    const marks = edgeFlow(box, [
      { ts: 2 * M, kind: 'stop', v: 50, price: 120.9 },
      { ts: 2 * M + 30_000, kind: 'ice', v: -40, price: 120.95 },
      { ts: 5 * M, kind: 'stop', v: -20, price: 119.1 },
      { ts: 6 * M, kind: 'stop', v: 30, price: 120 }, // middle: ignored
    ]);
    expect(marks).toHaveLength(2);
    expect(marks[0]).toMatchObject({ side: 'top', absorbed: true, iceV: -40 });
    expect(marks[1]).toMatchObject({ side: 'bottom', absorbed: false });
  });
});
