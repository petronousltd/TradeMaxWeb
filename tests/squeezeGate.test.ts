import { describe, expect, it } from 'vitest';
import { HOUR } from '../src/core/timeframes';
import type { Bar } from '../src/indicators/barTools';
import { freqOf, runSqueezeGate, SGB_DEFAULTS } from '../src/indicators/squeezeGate';
import { STRATEGIES } from '../src/notify/rules';
import { SGB_GROUPS, SGB_UI, sgbArmText, sgbEntryText } from '../src/ui/squeezeGateMount';

const f = (v: number) => v.toFixed(2);
const strategyOf = (text: string) => STRATEGIES.filter((s) => s.match.test(text)).map((s) => s.name);

/** Made-up candles with trends and quiet stretches; the same ones for the same seed. */
function market(seed: number, n = 1500): Bar[] {
  let s = seed, p = 100, drift = 0, size = 1;
  const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
  return Array.from({ length: n }, (_, i) => {
    if (i % 40 === 0) [drift, size] = [(rnd() - 0.5) * 0.5, 0.2 + rnd() * 1.2];
    const o = p, c = o + drift + (rnd() - 0.5) * size * 2, h = Math.max(o, c) + rnd() * size, l = Math.min(o, c) - rnd() * size;
    p = c;
    return { t: i * HOUR, o, h, l, c, v: 100 + rnd() * 100 };
  });
}

describe('Squeeze Gate engine', () => {
  const seeds = [7, 42, 2026];

  it('frequency presets pick the pause bars, swing and efficiency', () => {
    expect(freqOf({ freq: 'normal', cPause: 0, cPivot: 0, cEr: 0 })).toEqual({ K: 3, piv: 10, erMin: 0.35 });
    expect(freqOf({ freq: 'more', cPause: 0, cPivot: 0, cEr: 0 })).toEqual({ K: 2, piv: 5, erMin: 0.25 });
    expect(freqOf({ freq: 'max', cPause: 0, cPivot: 0, cEr: 0 })).toEqual({ K: 1, piv: 3, erMin: 0.15 });
    expect(freqOf({ freq: 'custom', cPause: 4, cPivot: 9, cEr: 0.4 })).toEqual({ K: 4, piv: 9, erMin: 0.4 });
  });

  it('every trade has ordered targets, a real stop on the right side, and a resolved result', () => {
    for (const s of seeds) {
      const b = market(s), r = runSqueezeGate(b, SGB_DEFAULTS, 0.01);
      for (const t of r.trades) {
        expect((t.entry - t.stop) * t.dir).toBeGreaterThan(0);
        expect(t.tps[0]).toBeCloseTo(t.target, 9);
        for (let k = 1; k < 3; k++) expect((t.tps[k] - t.tps[k - 1]) * t.dir).toBeGreaterThan(0);
        expect(t.dir === 1 ? b[t.i].c >= t.entry - 1e-9 : b[t.i].c <= t.entry + 1e-9).toBe(true);
        if (t.exitI !== undefined) {
          expect(t.exitI).toBeGreaterThan(t.i);
          expect(Number.isFinite(t.r!)).toBe(true);
          expect(t.reached).toBeGreaterThanOrEqual(0);
          expect(t.reached).toBeLessThanOrEqual(3);
        }
      }
      expect(r.wins + r.losses).toBe(r.trades.filter((t) => t.exitI !== undefined).length);
    }
  });

  it('never changes a past entry when later bars arrive', () => {
    for (const s of seeds) {
      const b = market(s), all = runSqueezeGate(b, SGB_DEFAULTS, 0.01).trades;
      for (const cut of [500, 900, 1300]) {
        const past = runSqueezeGate(b.slice(0, cut), SGB_DEFAULTS, 0.01).trades.filter((t) => t.i < cut - 100);
        const want = all.filter((t) => t.i < cut - 100);
        expect(past.map((t) => [t.i, t.dir, t.entry, t.stop])).toEqual(want.map((t) => [t.i, t.dir, t.entry, t.stop]));
      }
    }
  });

  it('breaks a squeeze coil at the close, entry at that close, stop at the opposite edge', () => {
    // High-volatility history to lift the rank baseline, a flat coil (lowest rank), then a strong close above it.
    const hist: Bar[] = Array.from({ length: 40 }, (_, i) => {
      const o = 100 + (i % 2 ? 3 : -3), c = 100 + (i % 2 ? -3 : 3);
      return { t: i * HOUR, o, c, h: Math.max(o, c) + 1, l: Math.min(o, c) - 1, v: 100 };
    });
    const coil: Bar[] = Array.from({ length: 8 }, (_, i) => ({ t: (40 + i) * HOUR, o: 100, c: 100.05, h: 100.1, l: 99.9, v: 100 }));
    const brk: Bar = { t: 48 * HOUR, o: 100, h: 101.2, l: 99.95, c: 101.1, v: 100 };
    const b = [...hist, ...coil, brk];
    const p = { ...SGB_DEFAULTS, rankLen: 20, rankMax: 40, coilMin: 6, contrMin: 0, coilAtr: 20, minScore: 0, useTrend: false, useCloud: false, useOrder: false };
    const r = runSqueezeGate(b, p, 0.01);
    const t = r.trades.at(-1)!;
    expect(t.dir).toBe(1);
    expect(t.i).toBe(48);
    expect(t.entry).toBeCloseTo(101.1, 9);
    expect(t.stop).toBeCloseTo(99.9, 9);
    expect(t.tps[0]).toBeCloseTo(101.1 + (101.1 - 99.9), 9);
    expect(r.gates.some((gt) => !gt.isTrend)).toBe(true);
  });

  it('respects the allowed direction, and the two gate switches', () => {
    for (const s of seeds) {
      const longs = runSqueezeGate(market(s), { ...SGB_DEFAULTS, side: 'long' }, 0.01).trades;
      expect(longs.every((t) => t.dir === 1)).toBe(true);
      const shorts = runSqueezeGate(market(s), { ...SGB_DEFAULTS, side: 'short' }, 0.01).trades;
      expect(shorts.every((t) => t.dir === -1)).toBe(true);
      expect(runSqueezeGate(market(s), { ...SGB_DEFAULTS, useSqueeze: false, useTrend: false }, 0.01).trades).toEqual([]);
      // A score ceiling above 100 can never be met.
      expect(runSqueezeGate(market(s), { ...SGB_DEFAULTS, minScore: 101 }, 0.01).trades).toEqual([]);
    }
  });

  it('a wick break enters within the breaking candle (at the edge or the open after a gap)', () => {
    for (const s of seeds) {
      const b = market(s), wick = runSqueezeGate(b, { ...SGB_DEFAULTS, breakMode: 'wick' }, 0.01).trades;
      for (const t of wick) {
        expect(t.entry).toBeGreaterThanOrEqual(b[t.i].l - 1e-9);
        expect(t.entry).toBeLessThanOrEqual(b[t.i].h + 1e-9);
        expect((t.entry - t.stop) * t.dir).toBeGreaterThan(0);
      }
    }
  });

  it('has a setting for every rule, and writes texts that belong to it', () => {
    const keys = SGB_GROUPS.flatMap(([, g]) => g.map((x) => x.k));
    for (const k of Object.keys(SGB_DEFAULTS)) expect(keys, k).toContain(k);
    for (const k of keys) expect(SGB_UI).toHaveProperty(k);
    const t = { i: 0, dir: 1 as const, entry: 100, stop: 99, target: 101, isTrend: false, kind: 'squeeze break', score: 72, tps: [101, 102, 103] as [number, number, number], reached: 0 };
    expect(strategyOf(sgbEntryText(t, 'X', f))).toEqual(['Squeeze Gate Breakout']);
    const g = { isTrend: false, dir: 1 as const, top: 101, bot: 99, startI: 0, armI: 5, state: 'armed' as const };
    expect(strategyOf(sgbArmText(g, 'X', f))).toEqual(['Squeeze Gate Breakout']);
  });
});
