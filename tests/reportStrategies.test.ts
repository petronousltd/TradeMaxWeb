import { describe, expect, it } from 'vitest';
import { REPORT_STRATEGIES } from '../src/report/strategies';

// 3,000 15-minute candles of a seeded random walk with trends and volatility clusters (no look-ahead in any engine).
function walk(n: number, tf: number, seed = 7) {
  let a = seed;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
  let p = 100;
  let drift = 0;
  const t0 = Date.UTC(2026, 9, 1);
  for (let i = 0; i < n; i++) {
    if (i % 150 === 0) drift = (rnd() - 0.5) * 0.08;
    const vol = 0.15 + 0.25 * Math.abs(Math.sin(i / 90));
    const o = p;
    const c = o + drift + (rnd() - 0.5) * vol * 2;
    const h = Math.max(o, c) + rnd() * vol;
    const l = Math.min(o, c) - rnd() * vol;
    out.push({ t: t0 + i * tf, o, h, l, c, v: 100 + rnd() * 900 });
    p = c;
  }
  return out;
}

describe('Report strategies: every adapter runs and returns well-formed closed trades', () => {
  it('lists the Indicators-tab engines with groups', () => {
    const ids = REPORT_STRATEGIES.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ['poi-cisd', 'alchemist', 'alchemy', 'seven-patterns', 'harmonics', 'bs-trading', 'pristine', 'double-rsi', 'drt', 'drt-cont', 'drt-hhll', 'drt-predictor', 'ny-orb', 'tm-structure', 'pressure-flip']) expect(ids).toContain(id);
    expect(REPORT_STRATEGIES.every((s) => !!s.group)).toBe(true);
  });

  for (const st of REPORT_STRATEGIES) {
    it(`${st.name}`, () => {
      const tf = st.tfProblem(st.defaultTf) ? 5 * 60_000 : st.defaultTf;
      const bars = walk(3000, tf);
      const ts = st.run(bars, 'TEST', 'Synthetic', tf);
      for (const t of ts) {
        expect(Number.isFinite(t.r)).toBe(true);
        expect(t.tExit).toBeGreaterThanOrEqual(t.tFill);
        expect((t.entry - t.sl) * t.dir).toBeGreaterThan(0);
        expect(t.r).toBeGreaterThan(-60); // a slipped stop can exceed −1R, never by orders of magnitude
      }
      // Sorted by fill time.
      for (let i = 1; i < ts.length; i++) expect(ts[i].tFill).toBeGreaterThanOrEqual(ts[i - 1].tFill);
    });
  }
});

describe('Report secondaries: Key Levels and AMD Cycle (signals only)', () => {
  for (const id of ['key-levels', 'amd-cycle']) {
    it(`${id} gives signal entries that confirm and exit a primary`, async () => {
      const { combineTrades } = await import('../src/report/combine');
      const st = REPORT_STRATEGIES.find((s) => s.id === id)!;
      expect(st.secondaryOnly).toBe(true);
      const tf = 15 * 60_000;
      const bars = walk(3000, tf);
      const t0 = performance.now();
      const sig = st.run(bars, 'TEST', 'Synthetic', tf).map((t) => ({ ...t, strategy: id }));
      expect(performance.now() - t0).toBeLessThan(20_000);
      expect(sig.length).toBeGreaterThan(0);
      for (const s of sig) {
        expect(s.r).toBe(0);
        expect(s.tExit).toBe(s.tFill);
        expect((s.entry - s.sl) * s.dir).toBeGreaterThan(0);
      }
      // A primary trade sitting on each signal (same side) is confirmed; one 4 bars later the opposite way is exited by the next opposite signal.
      const s0 = sig[0];
      const prim = { symbol: 'TEST', venue: 'Synthetic', strategy: 'p', dir: s0.dir, entry: s0.entry, sl: s0.sl, r: 1, how: 'tp', tFill: s0.tFill, tExit: s0.tFill + 4 * tf };
      const kept = combineTrades([prim, ...sig], { primary: 'p', secondaries: [id], mode: 'filter', agree: 'all', windowMs: tf });
      expect(kept.length).toBe(1);
      const opp = sig.find((s) => s.dir !== s0.dir);
      if (opp) {
        const long = { ...prim, tFill: opp.tFill - tf, tExit: opp.tFill + 50 * tf, dir: s0.dir as 1 | -1 };
        const ex = combineTrades([long, ...sig], { primary: 'p', secondaries: [id], mode: 'exit', agree: 'all', windowMs: tf });
        expect(ex[0].tExit).toBeLessThanOrEqual(opp.tFill);
        expect(ex[0].how).toContain('exit');
      }
    }, 60_000);
  }
});
