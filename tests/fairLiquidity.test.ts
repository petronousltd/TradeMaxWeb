import { describe, expect, it } from 'vitest';
import { runFairLiquidity, type FlBar } from '../src/indicators/fairLiquidity';
import { INDICATOR_MAP, defaultInputs } from '../src/indicators/library';
import { vhf } from '../src/indicators/rangeDetector';
import { runRadar } from '../src/indicators/reversalRadar';

const M = 15 * 60_000;
const T0 = Date.UTC(2026, 10, 2); // Monday
/** Three days of bars: day 1 ranges near 100, day 2 near 100, day 3 rallies to 108 (premium) with buying delta. */
function series(): FlBar[] {
  const out: FlBar[] = [];
  let p = 100;
  const push = (c: number, v = 100, delta = 0) => {
    const o = p;
    out.push({ t: T0 + out.length * M, o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c, v, delta });
    p = c;
  };
  for (let k = 0; k < 192; k++) push(100 + Math.sin(k / 4) * 1.5);
  for (let k = 0; k < 60; k++) push(p + 0.13, 150, 40);
  return out;
}

describe('Next Liquidity & Fair Price', () => {
  it('session VWAP component equals a hand-computed Σ(typical·vol)/Σvol for the day', () => {
    const bars = series();
    const r = runFairLiquidity(bars);
    const day = Math.floor(bars[bars.length - 1].t / 86_400_000);
    let pv = 0;
    let v = 0;
    for (const b of bars) {
      if (Math.floor(b.t / 86_400_000) !== day) continue;
      pv += ((b.h + b.l + b.c) / 3) * (b.v ?? 0);
      v += b.v ?? 0;
    }
    const vw = r.components.find((c) => c.name.startsWith('Session VWAP'))!;
    expect(vw.value).toBeCloseTo(pv / v, 9);
  });

  it('fair price is the weighted median of the benchmarks and the band contains it', () => {
    const bars = series();
    const r = runFairLiquidity(bars);
    const L = bars.length - 1;
    const xs = [...r.components].sort((a, b) => a.value - b.value);
    const tot = xs.reduce((s, x) => s + x.weight, 0);
    let acc = 0;
    let med = NaN;
    for (const x of xs) {
      acc += x.weight;
      if (acc >= tot / 2) {
        med = x.value;
        break;
      }
    }
    expect(r.fair[L]).toBeCloseTo(med, 9);
    expect(r.fairLo[L]).toBeLessThanOrEqual(r.fair[L]);
    expect(r.fairHi[L]).toBeGreaterThanOrEqual(r.fair[L]);
  });

  it('after a rally above value: premium, and the next liquidity is chosen with reasons', () => {
    const bars = series();
    const r = runFairLiquidity(bars);
    expect(r.zone).toBe('premium');
    expect(r.premiumAtr).toBeGreaterThan(0);
    const px = bars[bars.length - 1].c;
    // At the top of a fresh rally there is nothing resting above: either a target or an explicit price-discovery note.
    expect(!!r.next !== !!r.note).toBe(true);
    if (r.next) {
      expect(r.next.why.length).toBeGreaterThan(0);
      if (r.next.dir === 1) expect(r.next.level.price).toBeGreaterThan(px);
      else expect(r.next.level.price).toBeLessThan(px);
    } else {
      expect(r.note).toMatch(/price discovery/);
      expect(r.alt!.price).toBeLessThan(px);
    }
    // Below price: the day-2 range lows are sell-side liquidity.
    expect(r.liquidity.some((l) => l.side === 'below' && l.kind === 'stops')).toBe(true);
    for (const l of r.liquidity) expect(l.side).toBe(l.price >= px ? 'above' : 'below');
  });

  it('cross-checks: VHF matches the Pro platforms VHF, radar votes match the Pro indicators', () => {
    const bars = series();
    const d = { time: bars.map((b) => b.t), open: bars.map((b) => b.o), high: bars.map((b) => b.h), low: bars.map((b) => b.l), close: bars.map((b) => b.c), volume: bars.map((b) => b.v ?? 0), delta: bars.map((b) => b.delta ?? 0) };
    const def = INDICATOR_MAP.get('pp_vhf')!;
    const ref = (def.compute(d, defaultInputs(def)) as Record<string, number[]>).vhf;
    const mine = vhf(d.close, 28);
    for (let i = 40; i < bars.length; i++) expect(mine[i]).toBeCloseTo(ref[i], 9);
    const wt = INDICATOR_MAP.get('pp_wavetrend')!;
    const wt1 = (wt.compute(d, defaultInputs(wt)) as Record<string, number[]>).wt1;
    const r = runRadar(bars);
    const v = r.lastVotes.find((x) => x.name === 'WaveTrend ±60')!;
    const L = bars.length - 1;
    expect(v.vote).toBe(wt1[L] >= 60 ? 1 : wt1[L] <= -60 ? -1 : 0);
  });
});
