import { describe, expect, it } from 'vitest';
import { CDX_DEFAULTS, CdxBar, cdxBias, ema, htfBiasAt, nyMinutes, rma, runCdx } from '../src/indicators/cdx';

// Audit of src/indicators/cdx.ts against the user's "CDX V3 Pro (Rebuild)" Pine v6 script (v1.42.24 engine).
const M = 60_000;
const T0 = Date.UTC(2026, 10, 9, 0, 0);

function waves(phases: number, len = 60, start = 100): CdxBar[] {
  const out: CdxBar[] = [];
  let p = start;
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5) * 0.3;
  for (let g = 0; g < phases; g++) {
    const dir = g % 2 === 0 ? 1 : -1;
    for (let k = 0; k < len; k++) {
      const step = k % 9 < 6 ? dir * 1 : -dir * 0.8;
      const o = p;
      const c = p + step + rnd();
      out.push({ t: T0 + out.length * M, o, h: Math.max(o, c) + 0.3, l: Math.min(o, c) - 0.3, c });
      p = c;
    }
  }
  return out;
}
const bars = waves(8, 60);

describe('CDX audit — Pine semantics', () => {
  it('ta.ema is seeded with the SMA of the first n values; ta.rma (ATR) is Wilder', () => {
    const e = ema([2, 4, 6, 8], 3);
    expect(Number.isNaN(e[1])).toBe(true);
    expect(e[2]).toBe(4);
    expect(e[3]).toBeCloseTo(0.5 * 8 + 0.5 * 4, 12);
    const r = rma([3, 3, 3, 9], 3);
    expect(r[3]).toBeCloseTo((3 * 2 + 9) / 3, 12);
  });

  it('structure alignment reads the PREVIOUS completed HTF bar (lookahead_on + [1], no repaint)', () => {
    const htf = waves(2, 60).filter((_, i) => i % 15 === 0).map((x, k) => ({ ...x, t: T0 + k * 15 * M }));
    const bias = cdxBias(htf);
    for (let k = 1; k < htf.length; k++) {
      expect(htfBiasAt(htf, bias, htf[k].t)).toBe(bias[k - 1]); // first chart bar of HTF bar k
      expect(htfBiasAt(htf, bias, htf[k].t + 14 * M)).toBe(bias[k - 1]); // last chart bar of HTF bar k
    }
  });

  it('15:00–18:30 New York block: no signal opens inside it', () => {
    const r = runCdx(bars.map((x, i) => ({ ...x, t: Date.UTC(2026, 10, 9, 14) + i * 5 * M })), { ...CDX_DEFAULTS, mode: 'Signals only', noTrade: true });
    for (const m of r.markers) {
      const et = nyMinutes(Date.UTC(2026, 10, 9, 14) + m.i * 5 * M);
      expect(et >= 900 && et < 1110).toBe(false);
    }
  });

  it('stop mirrors TP1, capped at Max Stop × ATR (1.5 ATR / 3 ATR without a pool)', () => {
    for (const maxStop of [0.5, 3]) {
      const r = runCdx(bars, { ...CDX_DEFAULTS, mode: 'Signals only', maxStop });
      expect(r.trades.length).toBeGreaterThan(0);
      for (const t of r.trades) {
        const a = r.atr[t.i];
        const d1 = Math.abs(t.t1 - t.entry);
        const noPool = Math.abs(d1 - 1.5 * a) < 1e-9 && Math.abs(Math.abs(t.t2 - t.entry) - 3 * a) < 1e-9;
        expect(t.risk).toBeCloseTo(noPool ? 1.5 * a : Math.min(d1, maxStop * a), 9);
      }
    }
  });

  it('OTE warm-up: ta.lowest / ta.highest(orgLen) are na before orgLen bars — such a setup never fills', () => {
    const p = { ...CDX_DEFAULTS, mode: 'Signals + OTE' as const, oteLvl: 0.2, rallyEnt: false };
    const short = bars;
    expect(runCdx(short, p).trades.length).toBeGreaterThan(0);
    const r = runCdx(short, { ...p, orgLen: 1000 }); // every signal comes before bar 999
    expect(r.trades.length).toBe(0);
    expect(r.ote).toBeUndefined();
  });

  it('a pending OTE remembers its signal bar (the entry line starts there): a flip bar, origin before it, end at / after it', () => {
    let seen = 0;
    for (let n = 120; n <= bars.length; n += 7) {
      const r = runCdx(bars.slice(0, n));
      if (!r.ote) continue;
      seen++;
      const o = r.ote;
      expect(r.dir[o.sigI]).toBe(o.dir);
      expect(r.dir[o.sigI - 1]).toBe(-o.dir);
      expect(o.orgI).toBeLessThanOrEqual(o.sigI);
      expect(o.endI).toBeGreaterThanOrEqual(o.sigI);
      expect(o.sigI).toBeGreaterThan(n - 1 - 60);
    }
    expect(seen).toBeGreaterThan(0);
  });

  it('Supertrend / HA Supertrend / ATR Trail: direction +1 through rising stairs, −1 through falling ones', () => {
    for (const engine of ['Supertrend', 'HA Supertrend', 'ATR Trail'] as const) {
      const r = runCdx(bars, { ...CDX_DEFAULTS, engine, mode: 'Signals only' });
      expect(r.dir[55]).toBe(1);
      expect(r.dir[115]).toBe(-1);
    }
  });
});
