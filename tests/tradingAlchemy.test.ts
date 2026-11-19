import { describe, expect, it } from 'vitest';
import { AL_FAMILIES, AlBars, heikinAshi, maOf, runAlchemy, trendCatcherLine } from '../src/indicators/tradingAlchemy';

const H1 = 3_600_000;
const T0 = Date.UTC(2026, 0, 5);

function bars(closes: number[], step = H1, wick = 0.5): AlBars {
  return {
    time: closes.map((_, i) => T0 + i * step),
    open: closes.map((c, i) => (i ? closes[i - 1] : c)),
    high: closes.map((c, i) => Math.max(c, i ? closes[i - 1] : c) + wick),
    low: closes.map((c, i) => Math.min(c, i ? closes[i - 1] : c) - wick),
    close: closes,
  };
}
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 31 - 1;
  };
}
const walk = (n: number, seed: number) => {
  const r = rng(seed);
  const c: number[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) c.push((p += r() + 0.3 * Math.sin(i / 25)));
  return c;
};

describe('Trading Alchemy engine', () => {
  it('Heikin-Ashi follows the manual formula', () => {
    const b = bars([10, 11, 12]);
    const ha = heikinAshi(b);
    expect(ha.c[1]).toBeCloseTo((b.open[1] + b.high[1] + b.low[1] + b.close[1]) / 4, 12);
    expect(ha.o[1]).toBeCloseTo((ha.o[0] + ha.c[0]) / 2, 12);
    expect(ha.h[1]).toBe(Math.max(b.high[1], ha.o[1], ha.c[1]));
  });

  it('Hull and Mid-Keltner moving averages', () => {
    const x = Array.from({ length: 50 }, (_, i) => i);
    expect(maOf('hull', x, 9)[49]).toBeCloseTo(49, 6); // Hull has no lag on a line
    expect(maOf('midk', x, 5)[49]).toBeCloseTo(47, 9); // = SMA
  });

  it('TrendCatcher flips on a close through the trailing stop', () => {
    const c = [...Array.from({ length: 40 }, (_, i) => 100 + i), ...Array.from({ length: 30 }, (_, i) => 139 - 3 * i)];
    const tc = trendCatcherLine(bars(c), 3, 10);
    expect(tc.trend[35]).toBe(1);
    expect(tc.trend[69]).toBe(-1);
    // The up-trend stop never falls.
    for (let i = 12; i < 40; i++) if (tc.trend[i] === 1 && tc.trend[i - 1] === 1) expect(tc.stop[i]).toBeGreaterThanOrEqual(tc.stop[i - 1]);
    const r = runAlchemy('trendCatcher', bars(c), { tcEntry: -2, stopAtr: 0 });
    expect(r.trades.some((t) => t.dir === -1)).toBe(true);
  });

  it('market orders fill at the next open; stop entries at the level', () => {
    const c = [...Array.from({ length: 30 }, () => 100), 100, 103, 104, 105];
    const b = bars(c, H1, 0.2);
    const r = runAlchemy('donchian', b, { dcLen: 20, stopAtr: 0, reverse: true });
    const t = r.trades[0];
    expect(t.dir).toBe(1);
    expect(t.i).toBe(31);
    // Highest high of the 20 bars before was 100.2 → the stop fills there (the bar opened below it).
    expect(t.entry).toBeCloseTo(100.2, 6);
    const m = runAlchemy('maCross', bars([...Array.from({ length: 25 }, () => 100), 102, 103]), { maLen: 20, stopAtr: 0 });
    expect(m.trades[0].i).toBe(26);
    expect(m.trades[0].entry).toBe(102); // next bar's open = previous close in this data
  });

  it('exit layer: stop, breakeven after target 1, target 2', () => {
    const up = [...Array.from({ length: 25 }, () => 100), 102, 104, 106, 108, 110, 112, 114, 116, 118];
    const r = runAlchemy('maCross', bars(up), { maLen: 20, stopAtr: 2, t1Atr: 1, t1Exit: 50, t2Atr: 3, beAfterT1: true, reverse: false });
    const t = r.trades[0];
    expect(t.exits.map((x) => x.reason)).toEqual(['target 1', 'target 2']);
    expect(t.exits[0].frac).toBeCloseTo(0.5, 9);
    expect(t.r).toBeGreaterThan(0);
    // A fall straight away hits the initial stop.
    const dn = [...Array.from({ length: 25 }, () => 100), 102, 97, 92];
    const s = runAlchemy('maCross', bars(dn), { maLen: 20, stopAtr: 1, reverse: false });
    expect(s.trades[0].exits[0].reason).toBe('stop');
    expect(s.trades[0].r).toBeLessThanOrEqual(-0.99);
  });

  it('floor pivots use the previous day and place R1 / S1 breakout stops', () => {
    const day1 = [100, 110, 90, 100];
    const c = [...day1, ...Array.from({ length: 6 }, (_, i) => 100 + i)];
    const b: AlBars = {
      time: [...day1.map((_, i) => T0 + i * H1), ...Array.from({ length: 6 }, (_, i) => T0 + 86_400_000 + i * H1)],
      open: c,
      high: c.map((x) => x + 0.5),
      low: c.map((x) => x - 0.5),
      close: c,
    };
    const r = runAlchemy('floorPivots', b, { stopAtr: 0 });
    const P = r.lines.find((l) => l.id === 'p')!.values[5];
    const R1 = r.lines.find((l) => l.id === 'r1')!.values[5];
    expect(P).toBeCloseTo((110.5 + 89.5 + 100) / 3, 9);
    expect(R1).toBeCloseTo(2 * P - 89.5, 9);
    expect(r.signals.some((s) => s.tag === 'R1 breakout' && Math.abs(s.price - R1) < 1e-9)).toBe(true);
  });

  it('opening bar breakout: stop at the opposite side of the opening bar', () => {
    const c = [100, 100.2, 100.1, 101.5, 102, 102.5];
    const b = bars(c, H1, 0.3);
    const r = runAlchemy('openBar', b, { stopAtr: 0, obAddAtr: 0 });
    const t = r.trades.find((x) => x.dir === 1)!;
    expect(t).toBeDefined();
    expect(t.stop0).toBeCloseTo(b.low[0], 9);
  });

  it('every family runs on a random walk without errors', () => {
    const b = bars(walk(900, 5));
    for (const f of AL_FAMILIES) {
      const r = runAlchemy(f.id, b);
      expect(r.family).toBe(f.id);
      expect(Number.isFinite(r.stats.trades)).toBe(true);
      for (const t of r.trades) {
        expect(t.exitI).toBeGreaterThanOrEqual(t.i);
        expect(Number.isFinite(t.r)).toBe(true);
      }
    }
  });

  it('no look-ahead: future bars do not change past trades', () => {
    const c = walk(600, 9);
    const a = runAlchemy('heikinAshi', bars(c));
    const c2 = [...c.slice(0, 400), ...c.slice(400).map((x) => x + 30)];
    const b2 = runAlchemy('heikinAshi', bars(c2));
    const done = (r: typeof a) => r.trades.filter((t) => !t.open && t.exitI < 399).map((t) => [t.i, t.entry, t.exitPx]);
    expect(done(b2)).toEqual(done(a));
  });
});
