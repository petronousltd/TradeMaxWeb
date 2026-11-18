import { describe, expect, it } from 'vitest';
import { ewAnalyze, ewImpulseOk, ewStrikeStep, EwBar } from '../src/indicators/elliottOptions';
import { pvOptionPlan, pvTail, runPristine, PvBar } from '../src/indicators/pristineOptions';

/** Bars walking straight between the given prices, 1 price unit per bar, 0.6 wide. */
function path(points: number[]): EwBar[] {
  const out: EwBar[] = [];
  let t = 0;
  for (let k = 1; k < points.length; k++) {
    const a = points[k - 1], b = points[k];
    const n = Math.max(1, Math.round(Math.abs(b - a)));
    for (let j = 1; j <= n; j++) {
      const c = a + ((b - a) * j) / n;
      const o = a + ((b - a) * (j - 1)) / n;
      out.push({ t: (t += 60_000), o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c });
    }
  }
  return out;
}

describe('Elliott wave → options (Gorman, EWI)', () => {
  it('hard rules: wave 2 < 100 % of 1, wave 4 out of wave 1, wave 3 not the shortest', () => {
    expect(ewImpulseOk([100, 120, 110, 150, 140, 160])).toBe(true);
    expect(ewImpulseOk([100, 120, 99, 150, 140])).toBe(false); // wave 2 beyond the start
    expect(ewImpulseOk([100, 120, 110, 150, 118])).toBe(false); // wave 4 overlaps wave 1
    expect(ewImpulseOk([100, 120, 115, 125, 121, 150])).toBe(false); // wave 3 the shortest
    expect(ewStrikeStep(4850)).toBe(25);
    expect(ewStrikeStep(101)).toBe(0.5);
  });

  it('wave 5 after a shallow wave 4 → bullish credit ladder, unwind at the end of wave 1, W5 targets from 1→3', () => {
    const s = ewAnalyze(path([90, 100, 120, 110, 150, 140, 143])).setup!;
    expect(s.stage).toBe('w5');
    expect(s.dir).toBe(1);
    expect(s.labels.map((x) => x.label)).toEqual(['0', '1', '2', '3', '4']);
    expect(s.unwind).toBeCloseTo(120.3, 6);
    expect(s.strategy.name).toMatch(/Bear call ladder/);
    const w0 = s.labels[0].p, w3 = s.labels[3].p, w4 = s.labels[4].p;
    expect(s.targets.find((x) => x.label === 'W5 = .382 × 1→3')!.p).toBeCloseTo(w4 + 0.382 * (w3 - w0), 6);
    expect(s.channel).toBeDefined();
    expect(s.facts.join()).toMatch(/shallow/);
  });

  it('wave 5 after a deep wave 4 → call ratio backspread', () => {
    const s = ewAnalyze(path([90, 100, 120, 110, 150, 128, 131])).setup!;
    expect(s.stage).toBe('w5');
    expect(s.strategy.name).toMatch(/Call ratio backspread/);
  });

  it('5 waves done, the live leg turning down → countertrend bear put spread to the end of wave 4', () => {
    const s = ewAnalyze(path([90, 100, 120, 110, 150, 140, 165, 160])).setup!;
    expect(s.stage).toBe('corrA');
    expect(s.dir).toBe(-1);
    expect(s.strategy.name).toBe('Bear put spread');
    expect(s.targets.map((x) => x.label)).toContain('end of wave 4');
    expect(s.unwind).toBeGreaterThan(165);
  });

  it('wave C after A and B → bear put ladder, unwind at the end of B, C = A from B', () => {
    const s = ewAnalyze(path([90, 100, 120, 110, 150, 140, 165, 150, 158, 154])).setup!;
    expect(s.stage).toBe('corrC');
    expect(s.strategy.name).toBe('Bear put ladder');
    const A0 = s.labels.find((x) => x.label === '5')!.p, A1 = s.labels.find((x) => x.label === 'A')!.p, B = s.labels.find((x) => x.label === 'B')!.p;
    expect(s.unwind).toBeCloseTo(B, 9);
    expect(s.targets.find((x) => x.label === 'C = A')?.p ?? s.cluster).toBeDefined();
    expect(B - (A0 - A1)).toBeLessThan(s.entry);
  });

  it('wave 3 after a deep wave 2 → backspread, unwind at the start of wave 1', () => {
    const s = ewAnalyze(path([110, 100, 120, 108, 112])).setup!;
    expect(s.stage).toBe('w3');
    expect(s.unwind).toBeCloseTo(99.7, 6);
    expect(s.strategy.name).toMatch(/backspread/);
  });
});

describe('Pristine combination → buy calls / puts (Velez)', () => {
  /** Flat noise around 100, then a 4-bar red run through the lower band, then a green COG bar, then a rally. */
  function setup(): PvBar[] {
    const out: PvBar[] = [];
    let t = 0;
    for (let i = 0; i < 80; i++) {
      const c = 100 + (i % 2 ? 0.4 : -0.4);
      const o = 100 + (i % 2 ? -0.4 : 0.4);
      out.push({ t: (t += 86_400_000), o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c });
    }
    let p = 100;
    for (let k = 0; k < 4; k++) {
      const o = p, c = p - 1.5;
      out.push({ t: (t += 86_400_000), o, h: o + 0.2, l: c - 0.2, c });
      p = c;
    }
    out.push({ t: (t += 86_400_000), o: p, h: p + 0.9, l: p - 0.3, c: p + 0.8 }); // Bull COG
    for (let k = 0; k < 8; k++) {
      const o = p + 0.8 + k, c = o + 1;
      out.push({ t: (t += 86_400_000), o, h: c + 0.2, l: o - 0.2, c });
    }
    return out;
  }

  it('the 3–5 red run + Bull COG at the lower band with CCI(5) ≤ −100 → a buy, filled above the COG bar, T1 = 20 SMA', () => {
    const bars = setup();
    const r = runPristine(bars, { htfMult: 0 });
    const s = r.signals.find((x) => x.i === 84)!;
    expect(s).toBeDefined();
    expect(s).toMatchObject({ dir: 1, run: 4, trigger: 'COG', grade: 'B' });
    expect(s.cci).toBeLessThanOrEqual(-100);
    expect(s.fillI).toBe(85);
    expect(s.t1).toBeCloseTo(r.sma[84], 9);
    expect(s.outcome?.how).toMatch(/t1|t2/);
    expect(s.outcome!.r).toBeGreaterThan(0);
    const plan = pvOptionPlan(s, 86_400_000, 0);
    expect(plan.title).toMatch(/^BUY CALLS · grade B/);
    expect(plan.lines.join('\n')).toMatch(/Expiry: ≥ 30 days \(Swing/);
    expect(plan.lines.join('\n')).toMatch(/ITM/);
  });

  it('no signal without the band / CCI location, and tails need a long wick', () => {
    const flat: PvBar[] = Array.from({ length: 60 }, (_, i) => ({ t: i, o: 100, h: 100.5, l: 99.5, c: i % 2 ? 100.2 : 99.8 }));
    expect(runPristine(flat).signals).toEqual([]);
    expect(pvTail({ t: 0, o: 10, h: 10.2, l: 8, c: 10.1 }, 1)).toBe(true);
    expect(pvTail({ t: 0, o: 10, h: 10.2, l: 9.85, c: 10.1 }, 1)).toBe(false); // wick 0.15 of a 0.35 range
  });
});
