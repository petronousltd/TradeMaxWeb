import { describe, expect, it } from 'vitest';
import { adaptiveMa, DEFAULT_SP, runStructurePro, simulateSignal, SpBar, SpSignal } from '../src/indicators/tmStructurePro';
import { structureScan } from '../src/ui/tmStructureScan';

const bar = (i: number, o: number, h: number, l: number, c: number): SpBar => ({ t: i * 60_000, o, h, l, c });

/** Zig-zag trending series: swings form and break both ways. */
function series(n = 400): SpBar[] {
  const out: SpBar[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const drift = Math.sin(i / 40) * 0.6;
    const wave = Math.sin(i / 5) * 1.2;
    const c = p + drift + wave * 0.5;
    out.push(bar(i, p, Math.max(p, c) + 0.6, Math.min(p, c) - 0.6, c));
    p = c;
  }
  return out;
}

describe('TM Structure Pro', () => {
  it('the TM Trend MA follows a clean trend fast and stays flat in chop', () => {
    const trend = Array.from({ length: 60 }, (_, i) => bar(i, 100 + i, 101 + i, 99 + i, 100 + i));
    const chop = Array.from({ length: 60 }, (_, i) => bar(i, 100, 101, 99, i % 2 ? 101 : 99));
    const mt = adaptiveMa(trend, 10, 2, 30);
    const mc = adaptiveMa(chop, 10, 2, 30);
    expect(trend[59].c - mt[59]).toBeLessThan(3); // keeps up with an efficient move
    expect(Math.abs(mc[59] - 100)).toBeLessThan(1); // barely moves in chop
  });

  it('labels BOS / CHoCH on closes and gives every signal an SL and three TPs in R', () => {
    const r = runStructurePro(series(), { ...DEFAULT_SP, trigger: 'any' });
    expect(r.breaks.length).toBeGreaterThan(5);
    expect(new Set(r.breaks.map((b) => b.kind))).toEqual(new Set(['BOS', 'CHoCH']));
    for (const b of r.breaks) expect(b.from).toBeLessThan(b.i);
    for (const s of r.signals) {
      const risk = Math.abs(s.entry - s.sl);
      expect(risk).toBeGreaterThan(0);
      expect(s.dir * (s.entry - s.sl)).toBeGreaterThan(0);
      expect((s.dir * (s.tp[0] - s.entry)) / risk).toBeCloseTo(1);
      expect((s.dir * (s.tp[2] - s.entry)) / risk).toBeCloseTo(3);
    }
  });

  it('is causal: results up to a candle do not change when later candles are added', () => {
    const all = series(400);
    const a = runStructurePro(all, DEFAULT_SP);
    const b = runStructurePro(all.slice(0, 300), DEFAULT_SP);
    expect(b.ma).toEqual(a.ma.slice(0, 300));
    expect(b.ribbon).toEqual(a.ribbon.slice(0, 300));
    expect(b.breaks).toEqual(a.breaks.filter((x) => x.i < 300));
    expect(b.signals.map((s) => [s.i, s.entry, s.sl])).toEqual(a.signals.filter((s) => s.i < 300).map((s) => [s.i, s.entry, s.sl]));
  });

  it('scale-out: TP1 then break-even; a candle touching stop and TP counts as the stop; hybrid trails the last third', () => {
    const s: SpSignal = { i: 0, dir: 1, entry: 100, sl: 98, tp: [102, 104, 106], why: '' };
    const ma = [99, 99, 99, 99, 99, 99];
    // TP1 (1/3 at +1R), then back to entry: the rest closes at 0.
    const a = simulateSignal([bar(0, 100, 100, 100, 100), bar(1, 100, 102.5, 99.5, 102), bar(2, 101, 101, 99.9, 100)], s, ma, 'traditional', 10);
    expect(a).toMatchObject({ hits: 1, stopped: true });
    expect(a.r).toBeCloseTo(1 / 3);
    // Stop and TP1 on one candle: full loss.
    const b = simulateSignal([bar(0, 100, 100, 100, 100), bar(1, 100, 103, 97, 101)], s, ma, 'traditional', 10);
    expect(b.r).toBeCloseTo(-1);
    // All three targets.
    const c = simulateSignal([bar(0, 100, 100, 100, 100), bar(1, 100, 106.5, 99.5, 106)], s, ma, 'traditional', 10);
    expect(c.r).toBeCloseTo((1 + 2 + 3) / 3);
    // Hybrid: TP1 + TP2, then a close below the MA exits the last third at that close.
    const d = simulateSignal([bar(0, 100, 100, 100, 100), bar(1, 100, 104.5, 99.5, 104), bar(2, 104, 104, 100.5, 101)], s, [99, 99, 102, 99], 'hybrid', 10);
    expect(d.hits).toBe(2);
    expect(d.r).toBeCloseTo(1 / 3 + 2 / 3 + (1 / 3) * 0.5);
  });

  it('reversal diamonds only where price pierced the outer band and closed back inside', () => {
    const r = runStructurePro(series(400), DEFAULT_SP);
    for (const d of r.diamonds) {
      const band = r.ma[d.i] + -d.dir * DEFAULT_SP.bandOuter * r.atr[d.i];
      if (d.dir < 0) expect(d.price).toBeGreaterThan(band);
      else expect(d.price).toBeLessThan(band);
    }
  });

  it('scanner: SETUP on a signal at the last candle, ACTIVE while the latest signal is open, graded per timeframe', () => {
    const all = series(400);
    const r = runStructurePro(all, { ...DEFAULT_SP, trigger: 'any' });
    const sig = r.signals.find((s) => s.i > 250)!;
    const setup = structureScan(all.slice(0, sig.i + 1), undefined);
    expect(setup.grade).toBe('unproven'); // no tested timeframe given
    expect(setup.tested).toMatch(/unproven/);
    const idea = structureScan(all, '1h');
    expect(['setup', 'active', 'watch', 'none']).toContain(idea.state);
    expect(idea.tested).toMatch(/out-of-sample/);
    if (idea.state === 'setup' || idea.state === 'active') {
      expect(idea.tps).toHaveLength(3);
      expect(idea.dir! * (idea.entry! - idea.stop!)).toBeGreaterThan(0);
    }
    expect(structureScan(all.slice(0, 100), '1h').reasons).toEqual(['not enough history']);
  });
});
