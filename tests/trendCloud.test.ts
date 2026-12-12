import { describe, expect, it } from 'vitest';
import { trendCloud } from '../src/indicators/trendCloud';

describe('trend cloud', () => {
  it('follows an up leg then flips down once, stop trails in the trend direction', () => {
    const bars = [];
    for (let i = 0; i < 60; i++) {
      const c = i < 30 ? 100 + i : 130 - (i - 30) * 1.5;
      bars.push({ high: c + 0.5, low: c - 0.5, close: c });
    }
    const o = trendCloud(bars, { atrLen: 5, mult: 2, fast: 5, slow: 20 });
    expect(o.dir[25]).toBe(1);
    expect(o.dir[59]).toBe(-1);
    expect(o.flips.length).toBe(1);
    for (let i = 12; i < 29; i++) expect(o.stop[i + 1]).toBeGreaterThanOrEqual(o.stop[i]);
    expect(o.stop[25]).toBeLessThan(bars[25].close);
    expect(o.stop[59]).toBeGreaterThan(bars[59].close);
  });
});

describe('trend cloud signals', () => {
  it('filters range flips, marks a pullback entry in a trend and scores outcomes', async () => {
    const { trendSignals, efficiencyRatio } = await import('../src/indicators/trendCloud');
    const bars: Array<{ open: number; high: number; low: number; close: number }> = [];
    // Chop for 60 bars, then a steady rally with shallow pullbacks.
    for (let i = 0; i < 60; i++) {
      const c = 100 + (i % 4 < 2 ? 1.2 : -1.2);
      bars.push({ open: 100, high: c + 0.6, low: c - 0.6, close: c });
    }
    for (let i = 0; i < 80; i++) {
      const c = 100 + i * 0.8 - (i % 6 === 5 ? 1.6 : 0);
      bars.push({ open: c - 0.3, high: c + 0.5, low: c - 0.9, close: c });
    }
    const o = trendCloud(bars, { atrLen: 10, mult: 2.5, fast: 9, slow: 50 });
    const r = trendSignals(bars, o, { candle: false, erLen: 20, erMin: 0.3, bias: true, pullbacks: true, maxEntries: 3, targetR: 2, horizon: 40 });
    expect(efficiencyRatio(bars.map((b) => b.close), 50, 20)).toBeLessThan(0.1);
    expect(r.signals.every((x) => x.i >= 60)).toBe(true);
    expect(r.signals.some((x) => x.side === 1)).toBe(true);
    for (const x of r.signals) expect(['win', 'loss', 'expired', 'open']).toContain(x.outcome);
  });
});
