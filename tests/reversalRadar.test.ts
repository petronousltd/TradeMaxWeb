import { describe, expect, it } from 'vitest';
import { runRadar, type RrBar } from '../src/indicators/reversalRadar';

const M = 15 * 60_000;
const T0 = Date.UTC(2026, 10, 2);
/** Quiet chop, a fast rally to a spike top at bar `topAt`, then a sell-off. */
function series(): { bars: RrBar[]; topAt: number } {
  const out: RrBar[] = [];
  let p = 100;
  const push = (c: number, delta = 0) => {
    const o = p;
    out.push({ t: T0 + out.length * M, o, h: Math.max(o, c) + 0.15, l: Math.min(o, c) - 0.15, c, v: 100, delta });
    p = c;
  };
  for (let k = 0; k < 300; k++) push(100 + Math.sin(k / 3) * 0.6);
  for (let k = 0; k < 25; k++) push(p + 0.5 + (k > 18 ? 0.6 : 0), 30);
  const topAt = out.length;
  push(p + 1.2, -80); // spike top on selling delta
  for (let k = 0; k < 30; k++) push(p - 0.55, -20);
  return { bars: out, topAt };
}

describe('Reversal Radar', () => {
  it('scores the spike top as a stretched-up extreme point', () => {
    const { bars, topAt } = series();
    const r = runRadar(bars);
    expect(r.score[topAt]).toBeGreaterThanOrEqual(50);
    const e = r.extremes.find((x) => x.side === 'high' && Math.abs(x.i - topAt) <= 1);
    expect(e).toBeDefined();
    expect(e!.confirmI).toBe(e!.i + 3);
    expect(e!.votes.some((v) => v.name.startsWith('WaveTrend') && v.vote === 1)).toBe(true);
    expect(e!.votes.some((v) => v.name === 'Delta against the bar' && v.vote === 1)).toBe(true);
  });

  it('confirms a short reversal with a stop above the extreme and a target below', () => {
    const { bars, topAt } = series();
    const r = runRadar(bars);
    const rv = r.reversals.find((x) => x.dir === -1 && Math.abs(x.extreme.i - topAt) <= 1)!;
    expect(rv).toBeDefined();
    expect(rv.i).toBeGreaterThanOrEqual(rv.extreme.confirmI);
    expect(rv.stop).toBeGreaterThan(rv.extreme.price);
    expect(rv.t1).toBeLessThan(rv.price);
    expect(['A', 'B', 'C']).toContain(rv.letter);
  });

  it('is causal: nothing at the top before its confirming bar', () => {
    const { bars, topAt } = series();
    const early = runRadar(bars.slice(0, topAt + 3));
    expect(early.extremes.some((x) => Math.abs(x.i - topAt) <= 1)).toBe(false);
    const full = runRadar(bars);
    const cut = runRadar(bars.slice(0, topAt + 1));
    expect(cut.score[topAt]).toBe(full.score[topAt]);
  });

  it('lists points of interest with merged confluence tags', () => {
    const { bars } = series();
    const r = runRadar(bars);
    expect(r.pois.length).toBeGreaterThan(2);
    const tags = r.pois.flatMap((z) => z.tags);
    expect(tags.some((t) => t.startsWith('Prev'))).toBe(true);
    expect(tags.some((t) => t.startsWith('VWAP'))).toBe(true);
    for (let k = 1; k < r.pois.length; k++) expect(r.pois[k].lo).toBeGreaterThanOrEqual(r.pois[k - 1].lo);
    const last = bars[bars.length - 1].c;
    for (const z of r.pois) expect(z.side).toBe(z.mid >= last ? 'above' : 'below');
  });
});
