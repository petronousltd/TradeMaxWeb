import { describe, expect, it } from 'vitest';
import { candleConfirm } from '../src/indicators/candlePatterns';
import { patternTrader, wilson, DEFAULT_PT } from '../src/indicators/patternTrader';

type B = { open: number; high: number; low: number; close: number };
const bar = (o: number, c: number, w = 0.3): B => ({ open: o, close: c, high: Math.max(o, c) + w, low: Math.min(o, c) - w });

describe('candlestick confirmation', () => {
  it('detects bullish engulfing and its bearish mirror', () => {
    const bars = [bar(10, 10.2), bar(10.5, 10), bar(9.9, 10.8)];
    expect(candleConfirm(bars, 2, 1, 1)).toBe('engulfing');
    const m = bars.map((b) => ({ open: -b.open, close: -b.close, high: -b.low, low: -b.high }));
    expect(candleConfirm(m, 2, -1, 1)).toBe('engulfing');
    expect(candleConfirm(bars, 2, -1, 1)).toBeUndefined();
  });
  it('detects a hammer', () => {
    const bars = [bar(10, 10), { open: 10, close: 10.15, high: 10.2, low: 9 }];
    expect(candleConfirm(bars, 1, 1, 1)).toBe('pin');
  });
});

describe('pattern trader', () => {
  it('Wilson interval', () => {
    const [lo, hi] = wilson(5, 10);
    expect(lo).toBeGreaterThan(0.2);
    expect(hi).toBeLessThan(0.8);
  });
  it('finds a double bottom, enters on a confirming candle after the breakout and scores the trade', () => {
    const bars: B[] = [];
    const path = (from: number, to: number, steps: number) => {
      for (let s = 1; s <= steps; s++) {
        const c0 = from + ((to - from) * (s - 1)) / steps;
        const c1 = from + ((to - from) * s) / steps;
        bars.push(bar(c0, c1, 0.2));
      }
    };
    path(110, 100, 10); // down to the first bottom
    path(100, 106, 8); // neckline at 106
    path(106, 100.1, 8); // second bottom
    path(100.1, 105.8, 7); // back up under the neckline
    bars.push(bar(105.9, 105.7, 0.15)); // small down bar
    bars.push(bar(105.65, 106.7, 0.1)); // engulfing breakout through 106
    path(106.7, 125, 30); // follow-through
    const r = patternTrader(bars, { ...DEFAULT_PT, trendFilter: false });
    const dbl = r.patterns.find((p) => p.name === 'dbot');
    expect(dbl).toBeTruthy();
    const t = r.trades.find((x) => x.pattern === 'dbot');
    expect(t?.side).toBe(1);
    expect(t?.outcome).toBe('win');
    expect(r.stats[0].n).toBeGreaterThanOrEqual(1);
    expect(r.breakEven).toBeCloseTo(1 / 3);
  });
  it('never trades two positions at once', () => {
    const bars: B[] = [];
    let c = 100;
    for (let i = 0; i < 600; i++) {
      const n = c + Math.sin(i / 7) * 1.5 + Math.sin(i / 23) * 2;
      bars.push(bar(c, n, 0.4));
      c = n;
    }
    const r = patternTrader(bars, { ...DEFAULT_PT, trendFilter: false });
    for (let i = 1; i < r.trades.length; i++) expect(r.trades[i].i).toBeGreaterThan(r.trades[i - 1].exitAt);
  });
});
