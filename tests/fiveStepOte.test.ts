import { describe, expect, it } from 'vitest';
import { OTE_DEFAULTS, oteChecklist, oteLevel, runFiveStepOte, type OteBar } from '../src/indicators/fiveStepOte';

const M5 = 300_000;
const T0 = Date.UTC(2026, 10, 2, 8); // on the hour: 12 five-minute bars per 1h HTF candle
/** Bars moving linearly between [bar index, price] points (each bar: open → close, small wicks). */
function path(points: Array<[number, number]>, start = 0): OteBar[] {
  const out: OteBar[] = [];
  for (let s = 0; s + 1 < points.length; s++) {
    const [a, pa] = points[s];
    const [b, pb] = points[s + 1];
    for (let k = a; k < b; k++) {
      const o = pa + ((pb - pa) * (k - a)) / (b - a);
      const c = pa + ((pb - pa) * (k + 1 - a)) / (b - a);
      out.push({ t: T0 + (start + k) * M5, o, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, c });
    }
  }
  return out;
}
/**
 * The video, as numbers. HTF (1h): candle 0 around 110–112, candle 1 a big drop to 100, candle 2 back up to 104 at most
 * → bearish imbalance 104–110 (candle 2's high under candle 0's low). LTF (5m): a rally in higher highs — high 103,
 * low 102, high 103.5 (the recent high, under the imbalance), higher low 102.5 — then a spike to 106 into the
 * imbalance (the sweep), a drop through 102.5 (BOS) to 101, a retrace to 105 (through 71 %) and a fall to 99.
 */
const VIDEO: Array<[number, number]> = [
  [0, 111], [6, 111.9], [12, 110.2], // HTF candle 0
  [24, 100.2], // HTF candle 1: the drop
  [30, 103.9], [36, 101], // HTF candle 2: up to 103.9 and back (high 103.95 < 110.15 = candle 0's low)
  [42, 103], [46, 102], [52, 103.5], [56, 102.5], // LTF higher highs / higher lows
  [62, 106], // the sweep into the imbalance
  [72, 101], // the break of structure (through 102.5) and the range low
  [80, 105], // the retrace into the OTE (71 %)
  [92, 99], // the fall to the range low → TP
  [100, 100],
];

describe('5-Step OTE (video rules)', () => {
  it('levels: 71 % / 78.6 % / 88.6 % / −14.6 % / −27.2 % of a 1.08500 → 1.08300 range (the prompt’s check)', () => {
    const s = { r100: 1.085 };
    expect(oteLevel(s, 1.083, 0.71)).toBeCloseTo(1.08442, 6);
    expect(oteLevel(s, 1.083, 0.786)).toBeCloseTo(1.083 + 0.786 * 0.002, 9);
    expect(oteLevel(s, 1.083, 0.886)).toBeCloseTo(1.084772, 6);
    expect(oteLevel(s, 1.083, -0.146)).toBeCloseTo(1.082708, 6);
    expect(oteLevel(s, 1.083, -0.272)).toBeCloseTo(1.082456, 6);
  });

  it('the five steps in order: imbalance → sweep → BOS → range → 71 % short, stop above the high, target the range low', () => {
    const bars = path(VIDEO);
    const r = runFiveStepOte(bars);
    expect(r.htf).toBe(3_600_000);
    const z = r.zones.find((x) => x.dir === -1)!;
    expect(z.bot).toBeCloseTo(103.95, 6);
    expect(z.top).toBeCloseTo(110.15, 6);
    expect(r.setups).toHaveLength(1);
    const s = r.setups[0];
    expect(s.dir).toBe(-1);
    expect(s.swept.p).toBeCloseTo(103.55, 6); // the recent high, under the imbalance
    expect(s.r100).toBeCloseTo(106.05, 6); // the sweep high, inside the imbalance
    expect(s.bos!.p).toBeCloseTo(102.45, 6); // the last higher low
    expect(s.r0).toBeCloseTo(100.95, 6); // the range low
    expect(s.entry).toBeCloseTo(100.95 + 0.71 * (106.05 - 100.95), 6);
    expect(s.stop).toBeCloseTo(106.05, 6);
    expect(s.target).toBeCloseTo(100.95, 6);
    expect(s.rr).toBeCloseTo(0.71 / 0.29, 6); // ≈ 2.45 — "a one to two"
    expect(s).toMatchObject({ status: 'done', how: 'target', stage: 5 });
    expect(s.r).toBeCloseTo(0.71 / 0.29, 6);
  });

  it('no imbalance → no setup; a deeper entry and an extension target change the levels', () => {
    const noGap = path(VIDEO.map(([k, v]) => [k, k === 30 ? 111 : v] as [number, number]));
    expect(runFiveStepOte(noGap).setups).toHaveLength(0);
    const deep = runFiveStepOte(path(VIDEO), { ...OTE_DEFAULTS, entry: 0.786, target: -0.272 }).setups[0];
    expect(deep.entry).toBeCloseTo(100.95 + 0.786 * 5.1, 6);
    expect(deep.target).toBeCloseTo(100.95 - 0.272 * 5.1, 6);
    expect(deep.rr).toBeCloseTo((0.786 + 0.272) / 0.214, 6);
  });

  it('the minimum reward : risk filter, the stop buffer and the order expiry', () => {
    const f = runFiveStepOte(path(VIDEO), { ...OTE_DEFAULTS, minRR: 3 }).setups[0];
    expect(f.status).toBe('cancelled');
    expect(f.why).toMatch(/under 3/);
    const buf = runFiveStepOte(path(VIDEO), { ...OTE_DEFAULTS, stopBuf: 0.1 }).setups[0];
    expect(buf.stop).toBeCloseTo(106.05 + 0.51, 6);
    // No retrace: price keeps falling after the BOS → the order expires (or price hits the target first).
    const run = path(VIDEO.slice(0, 11).concat([[150, 90]]));
    const e = runFiveStepOte(run).setups[0];
    expect(e.status).toBe('cancelled');
    expect(e.why).toMatch(/no fill within 48 bars/);
  });

  it('long is the mirror image', () => {
    const bars = path(VIDEO).map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));
    const s = runFiveStepOte(bars).setups[0];
    expect(s.dir).toBe(1);
    expect(s.r100).toBeCloseTo(200 - 106.05, 6);
    expect(s.entry).toBeCloseTo(200 - (100.95 + 0.71 * 5.1), 6);
    expect(s).toMatchObject({ status: 'done', how: 'target' });
  });

  it('no look-ahead: what is decided on a bar never changes when more bars arrive', () => {
    const bars = path(VIDEO);
    const full = runFiveStepOte(bars).setups[0];
    for (let n = 40; n <= bars.length; n++) {
      const s = runFiveStepOte(bars.slice(0, n)).setups[0];
      if (!s) continue;
      expect(s.sweepI).toBe(full.sweepI);
      expect(s.swept).toEqual(full.swept);
      if (s.bos) expect(s.bos).toEqual(full.bos);
      if (s.fillI !== undefined) {
        expect(s.fillI).toBe(full.fillI);
        expect(s.entry).toBeCloseTo(full.entry!, 9);
      }
    }
  });

  it('rules checker: each rule turns ✓ in order and says what it waits for', () => {
    const bars = path(VIDEO);
    const at = (n: number) => oteChecklist(runFiveStepOte(bars.slice(0, n)), bars.slice(0, n), OTE_DEFAULTS);
    // Before the sweep: the key level is known; rule 2 names the recent high to take (103.55) and the imbalance edge.
    const a = at(57);
    expect(a.checks.map((c) => c.mark)).toEqual(['…', '…', '…', '…', '…']);
    expect(a.checks[0].text).toMatch(/bearish imbalance 103\.95–110\.15 \(1H\)/);
    expect(a.checks[1].text).toMatch(/above the recent high 103\.55 .*\(≥ 103\.95\)/);
    // Swept, no break yet: rule 3 names the level to close below (the last higher low 102.45).
    const b = at(65);
    expect(b.head).toMatch(/SHORT/);
    expect(b.checks.map((c) => c.mark)).toEqual(['✓', '✓', '…', '…', '…']);
    expect(b.checks[2].text).toMatch(/waiting for a close below 102\.45/);
    // Broken, order waiting at 71 %.
    const c = at(75);
    expect(c.checks.map((x) => x.mark)).toEqual(['✓', '✓', '✓', '✓', '…']);
    expect(c.checks[4].text).toMatch(/sell limit 104\.571 \(71 %\) waiting/);
    // Filled and the target hit.
    const d = at(bars.length);
    expect(d.checks.map((x) => x.mark)).toEqual(['✓', '✓', '✓', '✓', '✓', '✓']);
    expect(d.checks[5].text).toMatch(/target hit .* \+2\.45R/);
  });

  it('the swept high must form after the imbalance (not a swing from before it)', () => {
    // The only swing high under the zone is from before the HTF drop: no sweep is counted.
    const early: Array<[number, number]> = [[0, 103], [3, 103.5], [6, 103], [12, 111], [18, 111.9], [24, 110.2], [36, 100.2], [42, 103.9], [48, 101], [60, 106], [72, 101], [80, 105], [92, 99], [100, 100]];
    const r = runFiveStepOte(path(early));
    for (const s of r.setups) expect(path(early)[s.swept.i].t).toBeGreaterThanOrEqual(r.zones.find((z) => z === s.zone)!.t - r.htf);
  });
});
