import { describe, expect, it } from 'vitest';
import { FootprintBar, PriceGrid } from '../src/core/types';
import { candleToBar } from '../src/feeds/history';
import { ConfluenceContext, confluenceContext, confluenceSetup, DEFAULT_CONFLUENCE, simulateConfluence } from '../src/indicators/tmConfluence';
import type { XRayZone } from '../src/indicators/xray';
import { confluenceScan, regrid } from '../src/ui/tmScannerMount';

const grid = new PriceGrid(0.25);
const bar = (i: number, o: number, h: number, l: number, c: number, v = 100, approx = true): FootprintBar => {
  const b = candleToBar({ t: i * 60_000, o, h, l, c, v }, grid);
  return approx ? b : { ...b, approx: false };
};
const zone = (lo: number, hi: number): XRayZone => ({ price: (lo + hi) / 2, lo, hi, bins: 2, vol$: 1e6, delta$: 0, ratio: 0, side: 'balanced', peak$: 1e6, strength: 1, estimated: 1, anchor: 0 });
const ctxWith = (zones: XRayZone[], over: Partial<ConfluenceContext> = {}): ConfluenceContext => ({ zones, clusters: [{ lo: 99, hi: 101, vol$: 1, bins: 1, share: 0.3, poc: true, firstSeen: 0 }], poc: 100.5, pocBefore: 99, atr: 2, ...over });

describe('TM Confluence rule', () => {
  const flat = Array.from({ length: 30 }, (_, i) => bar(i, 102, 103, 101, 102));

  it('fade long: sweeps into the zone, closes back above with a rejection wick and volume', () => {
    const bars = [...flat, bar(30, 102, 102.4, 99.6, 102.2, 300)];
    const s = confluenceSetup(bars, 30, ctxWith([zone(99.5, 100.5)]), { ...DEFAULT_CONFLUENCE, mode: 'fade', pulse: 'both', strict: true, target: 2 });
    expect(s).toMatchObject({ dir: 1, entry: 102.2 });
    expect(s!.stop).toBeCloseTo(99.5 - 0.25 * 2);
    expect(s!.target).toBeCloseTo(102.2 + 2 * (102.2 - s!.stop));
    expect(s!.reasons.join(' ')).toMatch(/TM XRay/);
  });

  it('strict needs above-median volume; the POC-slope filter needs the slope in the trade direction', () => {
    const bars = [...flat, bar(30, 102, 102.4, 99.6, 102.2, 100)];
    expect(confluenceSetup(bars, 30, ctxWith([zone(99.5, 100.5)]), { ...DEFAULT_CONFLUENCE, strict: true })).toBeUndefined();
    const loud = [...flat, bar(30, 102, 102.4, 99.6, 102.2, 300)];
    expect(confluenceSetup(loud, 30, ctxWith([zone(99.5, 100.5)], { poc: 99, pocBefore: 100.5 }), { ...DEFAULT_CONFLUENCE, pulse: 'slope' })).toBeUndefined();
  });

  it('with real trades the candle delta must agree (TM Print Pro)', () => {
    const real = { ...bar(30, 102, 102.4, 99.6, 102.2, 300, false), delta: -50 };
    expect(confluenceSetup([...flat, real], 30, ctxWith([zone(99.5, 100.5)]), DEFAULT_CONFLUENCE)).toBeUndefined();
    expect(confluenceSetup([...flat, { ...real, delta: 50 }], 30, ctxWith([zone(99.5, 100.5)]), DEFAULT_CONFLUENCE)).toMatchObject({ dir: 1 });
  });

  it('simulation: a candle touching stop and target is a loss; a gap through the stop exits at the open', () => {
    const s = { i: 0, dir: 1 as const, entry: 100, stop: 98, target: 104, zone: zone(98, 99), inHvn: true, pocSlope: 1 as const, estimated: true, reasons: [] };
    expect(simulateConfluence([bar(0, 100, 100, 100, 100), bar(1, 100, 105, 97, 101)], s, 10)).toMatchObject({ outcome: 'lost', r: -1 });
    expect(simulateConfluence([bar(0, 100, 100, 100, 100), bar(1, 96, 97, 95, 96)], s, 10)).toMatchObject({ outcome: 'lost', r: -2 });
    expect(simulateConfluence([bar(0, 100, 100, 100, 100), bar(1, 100, 104.5, 99, 104)], s, 10)).toMatchObject({ outcome: 'won', r: 2 });
  });

  it('context uses only candles up to `end` (no look-ahead) and the scanner returns a graded idea', () => {
    const series: FootprintBar[] = [];
    let p = 100;
    for (let i = 0; i < 400; i++) {
      const n = p + Math.sin(i / 7) * 1.5;
      series.push(bar(i, p, Math.max(p, n) + 0.8, Math.min(p, n) - 0.8, n, 100 + (i % 9) * 20));
      p = n;
    }
    const a = confluenceContext(series, grid, 300);
    const b = confluenceContext(series.slice(0, 301), grid, 300);
    expect(a.zones.map((z) => z.price)).toEqual(b.zones.map((z) => z.price));
    expect(a.poc).toBe(b.poc);
    const { bars: rg, grid: g2 } = regrid(series);
    const idea = confluenceScan(rg, g2, 'crypto', '15m');
    expect(['setup', 'active', 'watch', 'none']).toContain(idea.state);
    expect(idea.tested).toMatch(/out-of-sample/);
    expect(idea.grade).toBeTruthy();
  });
});
