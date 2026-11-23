import { describe, expect, it } from 'vitest';
import {
  alignmentStats,
  dayCycleAlertJson,
  dayCycleNow,
  dcPhaseAt,
  DcBar,
  h4Start,
  runDayCycle,
} from '../src/indicators/dayCycle';
import { dcPhaseLabel, h4Tag, priceDecimals } from '../src/ui/dayCycleMount';

const M15 = 15 * 60_000;
const H = 3_600_000;
/** NY trade date 2026-11-18 (EST, UTC−5): starts 2026-11-17 18:00 NY = 23:00 UTC. */
const DAY0 = Date.UTC(2026, 10, 17, 23, 0);

/** 15m bars from closes (open = previous close, wicks ±0.2), with per-index overrides. */
function build(start: number, closes: number[], open0: number, over: Record<number, Partial<DcBar>> = {}): DcBar[] {
  let prev = open0;
  return closes.map((c, i) => {
    const o = prev;
    prev = c;
    const b: DcBar = { t: start + i * M15, o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c };
    return { ...b, ...over[i] };
  });
}

/** A textbook bullish NY day: Asia 100.3–101.7, London sweeps the low (99.5) and closes back inside, NY displaces up. */
function bullDay(): { bars: DcBar[]; iSweep: number; iDisp: number } {
  const A = Array.from({ length: 24 }, (_, k) => (k % 2 ? 100.5 : 101.5)); // 23:00–05:00 UTC
  const Mx = Array.from({ length: 28 }, (_, k) => (k % 2 ? 100.7 : 100.8)); // 05:00–12:00
  const D = [103, 103.5, 104, 104.5, 105, 105.5, 106, 106, 105.8, 105.9, 105.8, 105.9, 105.8, 105.9, 105.8, 105.9]; // 12:00–16:00
  const R = Array.from({ length: 24 }, (_, k) => (k % 2 ? 105.5 : 105.6)); // 16:00–22:00
  const C = [105.6, 105.5, 105.6, 105.5]; // 22:00–23:00
  const iSweep = 24 + 2;
  const bars = build(DAY0, [...A, ...Mx, ...D, ...R, ...C], 101, { [iSweep]: { h: 100.9, l: 99.5 } });
  return { bars, iSweep, iDisp: 24 + 28 };
}
const mirror = (bars: DcBar[]): DcBar[] => bars.map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));

describe('AMD cycle: clock phases', () => {
  it('day phases follow the New York clock, DST included', () => {
    const at = (h: number, m = 0) => Date.UTC(2026, 10, 18, h, m);
    expect(dcPhaseAt(Date.UTC(2026, 10, 17, 23, 30), 'day')).toBe('A'); // 18:30 EST
    expect(dcPhaseAt(at(4, 59), 'day')).toBe('A');
    expect(dcPhaseAt(at(5), 'day')).toBe('M'); // 00:00
    expect(dcPhaseAt(at(12), 'day')).toBe('D'); // 07:00
    expect(dcPhaseAt(at(16), 'day')).toBe('R'); // 11:00
    expect(dcPhaseAt(at(22), 'day')).toBe('C'); // 17:00
    // July (EDT, UTC−4): 18:30 NY = 22:30 UTC.
    expect(dcPhaseAt(Date.UTC(2026, 6, 15, 22, 30), 'day')).toBe('A');
    expect(dcPhaseLabel(at(12), 'day')).toBe('Distribution (NY AM)');
  });

  it('4H blocks are UTC-aligned (01:00, 05:00 … at UTC+1) with M / D / R by minutes', () => {
    const b = Date.UTC(2026, 10, 18, 12, 0);
    expect(h4Start(b + 2 * H + 5 * 60_000)).toBe(b);
    expect(new Date(h4Start(Date.UTC(2026, 10, 18, 3, 59))).getUTCHours()).toBe(0);
    expect(dcPhaseAt(b, '4h')).toBe('M');
    expect(dcPhaseAt(b + 59 * 60_000, '4h')).toBe('M');
    expect(dcPhaseAt(b + H, '4h')).toBe('D');
    expect(dcPhaseAt(b + 3 * H, '4h')).toBe('R');
    expect(dcPhaseLabel(b + 3 * H, '4h')).toBe('Reversal');
  });
});

describe('AMD cycle: the day', () => {
  it('textbook bullish day: Asia range, London sweep of the low reclaimed, NY displacement, bias hit', () => {
    const { bars, iSweep, iDisp } = bullDay();
    const r = runDayCycle(bars, {}, undefined, 'day');
    expect(r.cycles).toHaveLength(1);
    const d = r.cycles[0];
    expect(d.key).toBe('2026-11-18');
    expect(d.segments.map((s) => s.phase)).toEqual(['A', 'M', 'D', 'R', 'C']);
    expect(d.range?.hi).toBeCloseTo(101.7);
    expect(d.range?.lo).toBeCloseTo(100.3);
    expect(d.refOpen).toBe(100.5); // midnight open = first London bar's open
    expect(d.sweeps).toEqual([{ side: 'low', i: iSweep, extreme: 99.5, phase: 'M', reclaimI: iSweep }]);
    expect(d).toMatchObject({ bias: 1, iBias: iSweep, both: false, legFrom: 99.5, textbook: true, done: true, outcome: 'hit' });
    expect(d.disp).toMatchObject({ i: iDisp, dir: 1, close: 103 });
    expect(d.ext?.price).toBeCloseTo(106.2);
    expect(r.stats).toMatchObject({ cycles: 1, biased: 1, hits: 1, hitPct: 100, textbook: 1, textbookHitPct: 100 });
  });

  it('the bearish mirror sweeps the Asia high and is biased down', () => {
    const d = runDayCycle(mirror(bullDay().bars), {}, undefined, 'day').cycles[0];
    expect(d).toMatchObject({ bias: -1, textbook: true, outcome: 'hit' });
    expect(d.sweeps[0].side).toBe('high');
    expect(d.disp?.dir).toBe(-1);
  });

  it('sweeping both sides flips the bias and is not textbook', () => {
    const { bars, iSweep } = bullDay();
    // Later in London the Asia high is swept and closed back inside, before any displacement.
    const j = iSweep + 6;
    bars[j] = { ...bars[j], h: 102.5 };
    const d = runDayCycle(bars, {}, undefined, 'day').cycles[0];
    expect(d.sweeps.map((s) => s.side)).toEqual(['low', 'high']);
    expect(d.both).toBe(true);
    expect(d.textbook).toBe(false);
    expect(d.bias).toBe(-1);
  });

  it('the current candle mid-NY AM: not finished, Distribution, bullish expansion with targets', () => {
    const { bars, iDisp } = bullDay();
    const part = bars.slice(0, iDisp + 4);
    const nowTs = part[part.length - 1].t + M15;
    const r = runDayCycle(part, {}, nowTs, 'day');
    expect(r.cycles[0].done).toBe(false);
    expect(r.cycles[0].outcome).toBeUndefined();
    const n = dayCycleNow(r, nowTs, {}, (x) => x.toFixed(1), (i) => `#${i}`)!;
    expect(n.phase).toBe('D');
    expect(n.progress).toBe('A ✓ · M ✓ · D ▶ · R ○');
    expect(n.headline).toBe('Distribution · bullish expansion');
    expect(n.bias).toBe(1);
    expect(n.lines[0]).toMatch(/^Asia range 100\.3–101\.7/);
    expect(n.lines.some((l) => l.startsWith('Judas: Asia low swept #26'))).toBe(true);
    expect(n.targets.map((x) => x.price.toFixed(1))).toEqual(['101.7', '103.1', '104.5']);
  });

  it('in London before any sweep the status says so', () => {
    const { bars, iSweep } = bullDay();
    const part = bars.slice(0, iSweep);
    const nowTs = part[part.length - 1].t + M15;
    const n = dayCycleNow(runDayCycle(part, {}, nowTs, 'day'), nowTs, {}, (x) => x.toFixed(1), (i) => `#${i}`)!;
    expect(n.headline).toBe('Manipulation · no sweep of the Asia range yet');
    expect(n.progress).toBe('A ✓ · M ▶ · D ○ · R ○');
  });

  it('non-repainting: sweeps, bias and displacement on a shorter history match the full run', () => {
    const { bars } = bullDay();
    const full = runDayCycle(bars, {}, undefined, 'day').cycles[0];
    for (const k of [27, 40, 53, 60, 90]) {
      const d = runDayCycle(bars.slice(0, k), {}, undefined, 'day').cycles[0];
      for (const s of d.sweeps) {
        const f = full.sweeps.find((x) => x.side === s.side)!;
        expect(s.i).toBe(f.i);
        if (s.reclaimI !== undefined) expect(s.reclaimI).toBe(f.reclaimI);
      }
      if (d.iBias !== undefined) expect(d.iBias).toBe(full.iBias);
      if (d.disp) expect(d.disp).toEqual(full.disp);
    }
  });
});

describe('AMD cycle: 4H', () => {
  /** Block 08:00–12:00 UTC ranges 100.3–101.7; block 12:00 sweeps the high in its first hour, then displaces down. */
  function h4Pair(): DcBar[] {
    const b1 = Array.from({ length: 16 }, (_, k) => (k % 2 ? 100.5 : 101.5));
    const b2 = [101.6, 101.5, 101.6, 100.4, 99.8, 99.2, 98.8, 98.5, 98.6, 98.4, 98.5, 98.4, 98.6, 98.5, 98.4, 98.5];
    return build(Date.UTC(2026, 10, 18, 8, 0), [...b1, ...b2], 101, { 17: { h: 102.4 } }); // 12:15 sweeps 101.7 → 102.4
  }

  it('the prior 4H range is swept in the first hour, the bias is down, the displacement goes through the 4H open', () => {
    const r = runDayCycle(h4Pair(), {}, Date.UTC(2026, 10, 18, 16, 0), '4h');
    expect(r.cycles).toHaveLength(2);
    const [c1, c2] = r.cycles;
    expect(c1.range).toBeUndefined(); // no prior block in the data
    expect(c2.start).toBe(Date.UTC(2026, 10, 18, 12, 0));
    expect(c2.range?.hi).toBeCloseTo(101.7);
    expect(c2.range?.lo).toBeCloseTo(100.3);
    expect(c2.refOpen).toBe(100.5);
    expect(c2.segments.map((s) => s.phase)).toEqual(['M', 'D', 'R']);
    expect(c2.sweeps[0]).toMatchObject({ side: 'high', i: 17, phase: 'M', reclaimI: 17 });
    expect(c2).toMatchObject({ bias: -1, textbook: true, done: true, outcome: 'hit' });
    expect(c2.disp?.i).toBe(19);
    expect(h4Tag(c2, -1)).toBe('▼ bear ✓ · exp · hit');
    expect(h4Tag(c2, 1)).toBe('▼ bear ✗ · exp · hit');
    expect(h4Tag(c1, 0)).toBe('4H');
  });

  it('the running 4H block is not finished before its end', () => {
    const bars = h4Pair().slice(0, 22);
    const nowTs = bars[bars.length - 1].t + M15;
    const r = runDayCycle(bars, {}, nowTs, '4h');
    expect(r.cycles[1].done).toBe(false);
    const n = dayCycleNow(r, nowTs, {}, (x) => x.toFixed(1), (i) => `#${i}`)!;
    expect(n.phase).toBe('D');
    expect(n.headline).toMatch(/^Distribution · bearish/);
    expect(n.progress).toBe('A ✓ · M ✓ · D ▶ · R ○');
    expect(n.lines[0]).toMatch(/^Prior 4H range 100\.3–101\.7/);
  });

  it('4H cycles are split by agreement with the day bias in force', () => {
    const { bars } = bullDay();
    const day = runDayCycle(bars, {}, undefined, 'day').cycles;
    const h4 = runDayCycle(bars, {}, undefined, '4h').cycles;
    const s = alignmentStats(h4, day);
    const withDay = h4.filter((c) => c.bias !== undefined && c.iBias! >= day[0].iBias!);
    const al = withDay.filter((c) => c.bias === 1 && c.done && c.outcome).length;
    const ag = withDay.filter((c) => c.bias === -1 && c.done && c.outcome).length;
    expect(s.aligned.biased).toBe(al);
    expect(s.against.biased).toBe(ag);
  });
});

describe('AMD cycle: helpers', () => {
  it('price decimals and the alert payload', () => {
    expect(priceDecimals([531.25, 530.4])).toBe(2);
    expect(priceDecimals([1.08567, 1.0857])).toBe(5);
    expect(priceDecimals([100, 101])).toBe(0);
    const d = runDayCycle(bullDay().bars, {}, undefined, 'day').cycles[0];
    const j = JSON.parse(dayCycleAlertJson('DC_BIAS', 'day', d, 'R_100', '15m', Date.UTC(2026, 10, 18, 5, 30), { side: 'low' }));
    expect(j).toMatchObject({ event: 'DC_BIAS', cycle: 'day', symbol: 'R_100', tf: '15m', time: '2026-11-18T05:30:00.000Z', bias: 'bullish', refOpen: 100.5, side: 'low' });
    expect(j.rangeHigh).toBeCloseTo(101.7);
  });

  it('handles empty input', () => {
    expect(runDayCycle([]).cycles).toEqual([]);
  });
});
