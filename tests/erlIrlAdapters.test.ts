/**
 * Smoke test of every ERL/IRL adapter (src/ui/erlIrl/registry.ts) on one synthetic history: each runs without throwing,
 * returns valid signals (bar in range, stop on the losing side, target on the winning side, market entries at the bar's
 * close), and has no look-ahead (signals found on a shorter history are identical in the full run).
 */
import { describe, expect, it } from 'vitest';
import type { OrderflowApp } from '../src/app';
import { FootprintBar, PriceGrid } from '../src/core/types';
import type { EiBar, EiSignal } from '../src/indicators/erlIrl';
import { runErlIrl } from '../src/indicators/erlIrl';
import { EI_ADAPTERS } from '../src/ui/erlIrl/registry';

const M15 = 15 * 60_000;
const T0 = Date.UTC(2026, 9, 5, 0, 0); // a Monday
const N = 1500;
const CUT = 1100;

/** A seeded random walk with trends and ranges, volume and a rough delta. */
function history(): { bars: EiBar[]; fp: FootprintBar[] } {
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const bars: EiBar[] = [];
  const fp: FootprintBar[] = [];
  let x = 2000;
  for (let i = 0; i < N; i++) {
    const drift = Math.sin(i / 90) * 0.9;
    const o = x;
    const c = Math.round((o + (rnd() - 0.5) * 6 + drift) * 4) / 4;
    const h = Math.round((Math.max(o, c) + rnd() * 3) * 4) / 4;
    const l = Math.round((Math.min(o, c) - rnd() * 3) * 4) / 4;
    const v = 200 + Math.round(rnd() * 800);
    x = c;
    const t = T0 + i * M15;
    bars.push({ t, o, h, l, c, v });
    const delta = Math.round((c - o) * 40);
    fp.push({ start: t, open: o, high: h, low: l, close: c, volume: v, delta, maxDelta: Math.max(0, delta), minDelta: Math.min(0, delta), trades: Math.round(v / 3), levels: new Map(), approx: true });
  }
  return { bars, fp };
}

const { bars, fp } = history();
const app = {
  tradeTaps: new Set(),
  grid: new PriceGrid(0.25),
  feed: { symbol: 'TESTUSD', feedKind: 'deriv' },
  cfg: { timeframeMs: M15, strategy: { tz: 'America/New_York', sessionStart: '18:00' } },
  fp: { bars: fp },
  status: { state: 'live' },
} as unknown as OrderflowApp;
const ctxOf = (n: number) => ({ bars: bars.slice(0, n), fp: fp.slice(0, n), symbol: 'TESTUSD', barMs: M15, app });
const sigKey = (s: EiSignal) => `${s.key}|${s.i}|${s.dir}|${s.entry}|${s.stop}|${s.target}|${s.limit}`;

describe('ERL/IRL adapters', () => {
  it('every registered indicator has a unique id, a name, a group and a note', () => {
    const ids = EI_ADAPTERS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(25);
    for (const a of EI_ADAPTERS) expect(a.name && a.group && a.note).toBeTruthy();
  });

  for (const a of EI_ADAPTERS) {
    it(`${a.name}: valid signals, no look-ahead, graded by the layer`, () => {
      const full = a.signals(ctxOf(N));
      for (const s of full) {
        expect(s.i).toBeGreaterThanOrEqual(0);
        expect(s.i).toBeLessThan(N);
        expect(Number.isFinite(s.entry) && Number.isFinite(s.stop) && Number.isFinite(s.target)).toBe(true);
        expect((s.entry - s.stop) * s.dir).toBeGreaterThan(0);
        expect((s.target - s.entry) * s.dir).toBeGreaterThan(0);
        if (!s.limit) expect(s.entry).toBeCloseTo(bars[s.i].c, 6);
      }
      // No look-ahead: what the indicator knew at bar CUT is the same with the later bars present.
      // (Liquidity Plan measures its verdicts on the whole history, as in the app: excluded.)
      if (a.id !== 'liquidity-plan') {
        const fullKeys = new Set(full.map(sigKey));
        const part = a.signals(ctxOf(CUT)).filter((s) => s.i < CUT - 2);
        for (const s of part) expect(fullKeys.has(sigKey(s)), `${a.id} ${sigKey(s)}`).toBe(true);
      }
      const r = runErlIrl(bars, full, M15);
      expect(r.items.length).toBe(full.length);
      expect(r.stats.aPlus + r.stats.a + r.stats.none).toBe(full.length);
    });
  }
});
