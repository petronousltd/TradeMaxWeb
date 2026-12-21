import { describe, expect, it } from 'vitest';
import { clock, dayRange, runTrades } from '../src/indicators/communityCore';
import { COMMUNITY_ALL, communityRecord, communityScanHit } from '../src/indicators/communityScan';
import { CATEGORIES, defaultInputs, INDICATOR_MAP, type Ohlcv } from '../src/indicators/library';

/** 5-minute bars from 2026-03-02 00:00 New York (05:00 UTC), a seeded random walk with volume. */
function bars(n: number, stepMin = 5, seed = 7) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const t0 = Date.UTC(2026, 2, 2, 5, 0);
  const out: { t: number; o: number; h: number; l: number; c: number; v: number }[] = [];
  let px = 100;
  for (let i = 0; i < n; i++) {
    const o = px;
    const c = o * (1 + (rnd() - 0.5) * 0.006 + Math.sin(i / 40) * 0.0008);
    const h = Math.max(o, c) * (1 + rnd() * 0.002);
    const l = Math.min(o, c) * (1 - rnd() * 0.002);
    out.push({ t: t0 + i * stepMin * 60_000, o, h, l, c, v: 100 + Math.floor(rnd() * 900) });
    px = c;
  }
  return out;
}
const toD = (b: ReturnType<typeof bars>): Ohlcv => ({ time: b.map((x) => x.t), open: b.map((x) => x.o), high: b.map((x) => x.h), low: b.map((x) => x.l), close: b.map((x) => x.c), volume: b.map((x) => x.v), delta: b.map(() => 0) });

describe('community pack', () => {
  it('registers every def in the Community category', () => {
    expect(CATEGORIES).toContain('Community');
    expect(COMMUNITY_ALL.length).toBeGreaterThanOrEqual(35);
    for (const d of COMMUNITY_ALL) {
      expect(INDICATOR_MAP.get(d.id)).toBe(d);
      expect(d.category).toBe('Community');
      for (const id of ['buy', 'sell', 'entry', 'sl', 'tp']) expect(d.outputs.some((o) => o.id === id), `${d.id} ${id}`).toBe(true);
    }
  });

  it('every def computes full-length outputs and its signals never change once a bar has closed (no repaint)', () => {
    const b = bars(2400);
    const full = toD(b);
    const cut = 1700;
    const part = toD(b.slice(0, cut));
    let withSignals = 0;
    const silent: string[] = [];
    for (const d of COMMUNITY_ALL) {
      const p = defaultInputs(d);
      const a = d.compute(full, p);
      const z = d.compute(part, p);
      for (const o of d.outputs) expect(a[o.id]?.length, `${d.id}.${o.id}`).toBe(b.length);
      for (const id of ['buy', 'sell']) for (let i = 0; i < cut; i++) expect(z[id][i], `${d.id}.${id}@${i}`).toEqual(a[id][i]);
      if (a.buy.some(Number.isFinite) || a.sell.some(Number.isFinite)) withSignals++;
      else silent.push(d.id);
    }
    expect(silent.length, `no signals: ${silent.join(', ')}`).toBeLessThanOrEqual(4);
    expect(withSignals).toBeGreaterThan(0);
  });

  it('the New York clock follows DST', () => {
    const t = [Date.UTC(2026, 2, 6, 14, 30), Date.UTC(2026, 2, 9, 13, 30)]; // 9:30 EST, then 9:30 EDT
    const c = clock(t, 'New York');
    expect(c.min).toEqual([570, 570]);
    expect(c.wd).toEqual([5, 1]);
  });

  it('dayRange holds the opening range only after it completes', () => {
    const d = toD(bars(400));
    const c = clock(d.time, 'New York');
    const { hi } = dayRange(d, c, 570, 15);
    const i930 = c.min.indexOf(570);
    expect(Number.isNaN(hi[i930])).toBe(true);
    expect(hi[i930 + 2]).toBeCloseTo(Math.max(d.high[i930], d.high[i930 + 1], d.high[i930 + 2]));
    expect(hi[i930 + 5]).toBe(hi[i930 + 2]);
  });

  it('runTrades: stop first when one bar hits both, R and % recorded', () => {
    const d: Ohlcv = { time: [0, 1, 2, 3], open: [100, 100, 100, 100], high: [101, 100.5, 103, 100], low: [99, 99.5, 97, 100], close: [100, 100, 100, 100], volume: [1, 1, 1, 1], delta: [0, 0, 0, 0] };
    const t = runTrades(d, [{ i: 0, dir: 1, stop: 98 }], { targetR: 1 });
    expect(t.tp[0]).toBe(102);
    expect(t._r[2]).toBe(-1);
    expect(t._pct[2]).toBeCloseTo(-2);
    expect(t._pos[3]).toBe(0);
    const w = runTrades(d, [{ i: 0, dir: -1, stop: 102 }], { targetR: 0.25 });
    expect(w._r[1]).toBeCloseTo(0.25);
    expect(communityRecord(w)).toMatchObject({ n: 1, wins: 1 });
  });

  it('scanner rows rank a fresh signal and an open trade, with a record', () => {
    const b = bars(1500);
    for (const id of ['cs_orb', 'cp_ema6', 'cp_kernel']) {
      const def = COMMUNITY_ALL.find((x) => x.id === id)!;
      const h = communityScanHit(def, b);
      expect(h.rank).toBeGreaterThanOrEqual(0);
      expect(h.lines.length).toBeGreaterThan(0);
      expect(h.record).toMatch(/trades/);
      if (h.rank >= 4) expect(h.dir === 1 || h.dir === -1).toBe(true);
    }
  });
});
