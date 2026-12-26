import { describe, expect, it } from 'vitest';
import { bsActiveZones, runBsTrading, BsBar } from '../src/indicators/bsTrading';

let t = 0;
const bar = (o: number, h: number, l: number, c: number): BsBar => ({ t: (t += 60_000), o, h, l, c });
/** Gentle noise, a 2-candle base at ~100, a big rally candle, a long trip away, then a return into the zone. */
function demandSetup(): BsBar[] {
  t = 0;
  const out: BsBar[] = [];
  for (let i = 0; i < 30; i++) out.push(i % 2 ? bar(101, 101.6, 100.4, 100.8) : bar(100.8, 101.4, 100.2, 101)); // ATR ≈ 1.2
  out.push(bar(101, 101.1, 100, 100.1), bar(100.1, 100.2, 99.7, 99.8)); // drop into the base (big bodies)
  out.push(bar(99.9, 100.3, 99.6, 100.1), bar(100.1, 100.4, 99.7, 100)); // base (small bodies)
  out.push(bar(100, 104, 99.9, 103.8)); // leg-out: big body
  for (let i = 0; i < 12; i++) out.push(bar(103.8 + i * 0.3, 104.4 + i * 0.3, 103.6 + i * 0.3, 104.1 + i * 0.3)); // long trip away
  for (let i = 0; i < 8; i++) out.push(bar(107 - i * 0.8, 107.2 - i * 0.8, 106.1 - i * 0.8, 106.2 - i * 0.8)); // return
  out.push(bar(100.6, 100.8, 100, 100.5)); // touches the proximal line (~100.1)
  for (let i = 0; i < 15; i++) out.push(bar(100.5 + i * 0.6, 101.4 + i * 0.6, 100.4 + i * 0.6, 101.1 + i * 0.6)); // the bounce
  return out;
}

describe('BS Trading — supply & demand (Kenneth Lee / Seiden)', () => {
  it('finds the Drop-Base-Rise demand zone: proximal = the base bodies’ top, distal = the base low', () => {
    const bars = demandSetup();
    const r = runBsTrading(bars, { htfMult: 0 });
    const z = r.zones.find((x) => x.side === 1 && x.type === 'DBR')!;
    expect(z).toBeDefined();
    expect(z.proximal).toBeCloseTo(100.1, 9);
    expect(z.distal).toBeCloseTo(99.6, 9);
    expect(z.departure).toBeGreaterThanOrEqual(2);
    expect(z.failed).toBe(false);
  });

  it('scores the first return (10 max) and places the limit order; T1 = the opposing zone known by then', () => {
    const bars = demandSetup();
    const r = runBsTrading(bars, { htfMult: 0 });
    const z = r.zones.find((x) => x.side === 1 && x.type === 'DBR')!;
    expect(z.tests).toBe(1);
    expect(z.score).toMatchObject({ strength: 2, rr: 2, bigPicture: 1, tests: 2, time: 1, arrival: 1, total: 9 });
    expect(z.entryMode).toBe('limit');
    const tr = r.trades.find((x) => x.zone === z.id)!;
    expect(tr).toMatchObject({ side: 1, mode: 'limit' });
    expect(tr.entry).toBeCloseTo(100.1, 9);
    expect(tr.stop).toBeLessThan(z.distal);
    // The supply at the top of the trip (already left behind when price came back) is the target.
    const supply = r.zones.find((x) => x.side === -1 && x.known < tr.i && x.proximal > tr.entry)!;
    expect(tr.t1).toBeCloseTo(supply.proximal, 9);
    expect(tr.outcome?.how).toBe('t1');
    expect(tr.outcome!.r).toBeCloseTo((tr.t1 - tr.entry) / (tr.entry - tr.stop), 9);
    // What the trade shows at its entry is what it shows later.
    const then = runBsTrading(bars.slice(0, tr.i + 1), { htfMult: 0 }).trades.find((x) => x.i === tr.i)!;
    expect(then.t1).toBeCloseTo(tr.t1, 9);
    expect(then.score).toBe(tr.score);
  });

  it('a close through the distal line kills the zone', () => {
    const bars = demandSetup().slice(0, 52);
    bars.push(bar(100, 100.1, 98, 98.2));
    const r = runBsTrading(bars, { htfMult: 0 });
    const z = r.zones.find((x) => x.side === 1 && x.type === 'DBR')!;
    expect(z.deadAt).toBeDefined();
    expect(bsActiveZones(r, bars).some((x) => x.id === z.id)).toBe(false);
  });
});
