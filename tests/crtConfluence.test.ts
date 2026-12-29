import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import type { CrtBar } from '../src/indicators/crt';
import { CRTC_DEFAULTS, type CrtConfParams, runCrtConfluence } from '../src/indicators/crtConfluence';
import { STRATEGIES } from '../src/notify/rules';
import { CRTC_GROUPS, CRTC_UI, crtcEntryText } from '../src/ui/crtConfluenceMount';

const f = (v: number) => v.toFixed(2);
const strategyOf = (text: string) => STRATEGIES.filter((s) => s.match.test(text)).map((s) => s.name);
const CHART = 900_000, REF = 3_600_000; // 15m chart, 1h reference

/** A seeded 15-minute walk with trends and quiet stretches. */
function walk(seed: number, n = 3000): Bar[] {
  let s = seed, p = 1000, drift = 0, size = 1;
  const rnd = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
  return Array.from({ length: n }, (_, i) => {
    if (i % 32 === 0) [drift, size] = [(rnd() - 0.5) * 0.8, 0.4 + rnd() * 2];
    const o = p, c = o + drift + (rnd() - 0.5) * size * 2, h = Math.max(o, c) + rnd() * size, l = Math.min(o, c) - rnd() * size;
    p = c;
    return { t: i * CHART, o, h, l, c, v: 100 + rnd() * 100 };
  });
}
/** Resample chart bars into reference candles (floor-aligned). */
function resample(b: readonly Bar[], tf: number): CrtBar[] {
  const out: CrtBar[] = [];
  for (const x of b) {
    const t = Math.floor(x.t / tf) * tf, last = out[out.length - 1];
    if (last?.t === t) { last.h = Math.max(last.h, x.h); last.l = Math.min(last.l, x.l); last.c = x.c; }
    else out.push({ t, o: x.o, h: x.h, l: x.l, c: x.c });
  }
  return out;
}
/** Only fully-closed reference candles (their window ends within the chart's data). */
const closedRef = (b: readonly Bar[], tf: number) => resample(b, tf).filter((r) => r.t + tf <= b[b.length - 1].t + CHART);

describe('CRT Confluence engine', () => {
  const seeds = [7, 42, 2026];

  it('has a setting for every rule, and a UI value for every setting', () => {
    const keys = CRTC_GROUPS.flatMap(([, g]) => g.map((x) => x.k));
    for (const k of Object.keys(CRTC_DEFAULTS)) expect(keys, k).toContain(k);
    for (const k of keys) expect(CRTC_UI).toHaveProperty(k);
  });

  it('every trade has a real stop on the right side, ordered targets and a resolved result', () => {
    for (const s of seeds) {
      const b = walk(s), ref = closedRef(b, REF);
      const r = runCrtConfluence(b, CRTC_DEFAULTS, CHART, ref);
      for (const t of r.setups) {
        expect((t.entry - t.stop) * t.dir, 'risk').toBeGreaterThan(0);
        expect((t.tp3 - t.entry) * t.dir, 'reward').toBeGreaterThan(0);
        for (const a of [t.tp1, t.tp2, t.tp3]) expect((a - t.entry) * t.dir).toBeGreaterThan(0);
        expect((t.tp2 - t.tp1) * t.dir).toBeGreaterThanOrEqual(0);
        expect((t.tp3 - t.tp2) * t.dir).toBeGreaterThanOrEqual(0);
        expect(t.rr).toBeGreaterThanOrEqual(CRTC_DEFAULTS.minRr);
        expect(t.score).toBeGreaterThanOrEqual(CRTC_DEFAULTS.minScore);
        if (t.exitI !== undefined) {
          expect(t.exitI).toBeGreaterThan(t.i);
          expect(Number.isFinite(t.r!)).toBe(true);
          expect(t.reached).toBeGreaterThanOrEqual(0);
          expect(t.reached).toBeLessThanOrEqual(3);
        }
      }
      expect(r.wins + r.losses).toBe(r.setups.filter((t) => t.exitI !== undefined).length);
    }
  });

  it('never changes a past entry when later candles arrive', () => {
    for (const s of seeds) {
      const b = walk(s), all = runCrtConfluence(b, CRTC_DEFAULTS, CHART, closedRef(b, REF)).setups;
      for (const cut of [1200, 2000, 2600]) {
        const sub = b.slice(0, cut), bound = sub[sub.length - 1].t - REF; // only setups confirmed well before the cut
        const past = runCrtConfluence(sub, CRTC_DEFAULTS, CHART, closedRef(sub, REF)).setups.filter((t) => t.tConf <= bound);
        const want = all.filter((t) => t.tConf <= bound);
        expect(past.map((t) => [t.i, t.dir, t.entry, t.stop, t.tConf, t.score])).toEqual(want.map((t) => [t.i, t.dir, t.entry, t.stop, t.tConf, t.score]));
      }
    }
  });

  it('reads a textbook CRT: C1 range, low sweep, close back inside → the levels', () => {
    // Flat warm-up (no sweeps), then C1 the range and C2 sweeping the low and closing back inside.
    const warm: CrtBar[] = Array.from({ length: 15 }, (_, i) => ({ t: i * REF, o: 100, h: 100.5, l: 99.5, c: 100 }));
    const c1: CrtBar = { t: 15 * REF, o: 100, h: 110, l: 90, c: 105 };
    const c2: CrtBar = { t: 16 * REF, o: 95, h: 102, l: 85, c: 94 };
    const ref = [...warm, c1, c2];
    const bars: Bar[] = ref.map((x) => ({ ...x, v: 100 }));
    const p: CrtConfParams = { ...CRTC_DEFAULTS, refTf: REF, slBufAtr: 0, useQuality: false, useBias: false, useKill: false, useKey: false, killStrict: false, keyStrict: false, minRr: 0, minScore: 0 };
    const r = runCrtConfluence(bars, p, REF, ref);
    const t = r.setups.find((x) => x.t2 === c2.t)!;
    expect(t).toBeTruthy();
    expect(t.dir).toBe(1);
    expect(t.crh).toBeCloseTo(110, 9);
    expect(t.crl).toBeCloseTo(90, 9);
    expect(t.sweep).toBeCloseTo(85, 9);
    expect(t.entry).toBeCloseTo(94, 9);
    expect(t.stop).toBeCloseTo(85, 9);
    expect(t.tp1).toBeCloseTo(100, 9); // CRL + 0.5 × 20
    expect(t.tp2).toBeCloseTo(108, 9); // CRL + 0.9 × 20
    expect(t.tp3).toBeCloseTo(110, 9); // CRH
  });

  it('a bearish CRT: high sweep, close back inside → a short to CRL', () => {
    const warm: CrtBar[] = Array.from({ length: 15 }, (_, i) => ({ t: i * REF, o: 100, h: 100.5, l: 99.5, c: 100 }));
    const c1: CrtBar = { t: 15 * REF, o: 100, h: 110, l: 90, c: 95 };
    const c2: CrtBar = { t: 16 * REF, o: 105, h: 115, l: 98, c: 106 };
    const ref = [...warm, c1, c2];
    const bars: Bar[] = ref.map((x) => ({ ...x, v: 100 }));
    const p: CrtConfParams = { ...CRTC_DEFAULTS, refTf: REF, slBufAtr: 0, useQuality: false, useBias: false, useKill: false, useKey: false, minRr: 0, minScore: 0 };
    const t = runCrtConfluence(bars, p, REF, ref).setups.find((x) => x.t2 === c2.t)!;
    expect(t.dir).toBe(-1);
    expect(t.sweep).toBeCloseTo(115, 9);
    expect(t.entry).toBeCloseTo(106, 9);
    expect(t.stop).toBeCloseTo(115, 9);
    expect(t.tp3).toBeCloseTo(90, 9);
  });

  it('respects the allowed direction', () => {
    for (const s of seeds) {
      const b = walk(s), ref = closedRef(b, REF);
      const longs = runCrtConfluence(b, { ...CRTC_DEFAULTS, side: 'long' }, CHART, ref).setups;
      expect(longs.every((t) => t.dir === 1)).toBe(true);
      const shorts = runCrtConfluence(b, { ...CRTC_DEFAULTS, side: 'short' }, CHART, ref).setups;
      expect(shorts.every((t) => t.dir === -1)).toBe(true);
      // A score ceiling above 100 can never be met.
      expect(runCrtConfluence(b, { ...CRTC_DEFAULTS, minScore: 101 }, CHART, ref).setups).toEqual([]);
    }
  });

  it('writes an entry text that belongs only to it', () => {
    const t = { dir: 1 as const, entry: 100, stop: 95, tp1: 102, tp2: 108, tp3: 110, score: 72, biasOk: true, inKill: true, atKey: false } as Parameters<typeof crtcEntryText>[0];
    expect(strategyOf(crtcEntryText(t, 'XAUUSD', f))).toEqual(['CRT Confluence']);
  });
});
