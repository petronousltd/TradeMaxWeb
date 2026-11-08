import { describe, expect, it } from 'vitest';
import { DEFAULT_DRT, DEFAULT_DRT_CONT, DrtBar, drtHtfBias, drtStatus, runDrt, runDrtContinuation } from '../src/indicators/drt';
import { SMC_DETECTORS } from '../src/setups/detectors/struct/smc';
import type { SBar, SetupContext } from '../src/setups/types';

// The lesson's long example: old swing low 97 → rally to the DRH 104 → drop that raids the 97 low (DRL 96)
// → a candle closes above the 25DRT (98) → pullback entry at the 25DRT → target the DRH.
// [o, h, l, c]
const RAW: Array<[number, number, number, number]> = [
  ...Array.from({ length: 20 }, () => [100, 100.5, 99.5, 100] as [number, number, number, number]),
  [99.5, 99.8, 97, 98], // 20 old swing low 97 = sell-side liquidity
  [98, 99, 98, 98.5],
  [98.5, 99.5, 98.5, 99.2],
  [99.2, 101, 99, 100.8],
  [100.8, 104, 100.5, 103.5], // 24 DRH 104
  [103.5, 103.8, 102, 102.5],
  [102.5, 102.8, 100, 100.5],
  [100.5, 101, 98.5, 99],
  [99, 99.2, 96.5, 97.2], // 28 RAID below 97
  [97.2, 97.5, 96, 96.8], // 29 DRL 96 → range 96–104, 25DRT 98, 50DRT 100
  [96.8, 97.8, 96.5, 97.6], // 30 close below the 25DRT
  [97.6, 99, 97.4, 98.6], // 31 CLOSE THROUGH the 25DRT → confirmed
  [98.6, 99.5, 98.4, 99.2],
  [99.2, 99.4, 97.9, 98.3], // 33 pullback fills the 25DRT limit at 98
  [98.3, 100, 98.1, 99.8],
  [99.8, 102, 99.5, 101.8], // 35 first close above the 50DRT
  [101.8, 104.3, 101.5, 104], // 36 DRH reached
  ...Array.from({ length: 6 }, () => [104, 104.2, 103.6, 104] as [number, number, number, number]),
];
const bars: DrtBar[] = RAW.map(([o, h, l, c], i) => ({ t: i * 3_600_000, o, h, l, c }));
const mirror: DrtBar[] = bars.map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));
// This chart has a single top (no relative equal highs), so the Type 2 equal-highs rule is switched off here.
const P = { ...DEFAULT_DRT, k: 2, requireEqual: false };

describe('DRT model (raid → close through the 25DRT → entry)', () => {
  it('finds the range from the raid and confirms on the close through the 25DRT', () => {
    const { ranges } = runDrt(bars, P);
    expect(ranges).toHaveLength(1);
    const r = ranges[0];
    expect(r.dir).toBe(1);
    expect(r.sweepI).toBe(28);
    expect(r.defI).toBe(31);
    expect(r.raided).toBe(97);
    expect(r.lo).toBe(96);
    expect(r.hi).toBe(104);
  });

  it('Entry 1 — 25DRT limit, stop below the DRL, target the DRH', () => {
    const { ranges, trades } = runDrt(bars, P);
    const r = ranges[0];
    expect(r.entry).toBeCloseTo(98, 9);
    expect(r.stop).toBeLessThan(96);
    expect(r.target).toBe(104);
    expect(trades).toHaveLength(1);
    expect(trades[0].i).toBe(33);
    expect(trades[0].entry).toBeCloseTo(98, 9);
    expect(trades[0].how).toBe('target');
    expect(trades[0].exitI).toBe(36);
    expect(trades[0].r).toBeCloseTo(6 / (98 - r.stop), 9);
    expect(trades[0].r).toBeGreaterThan(2.5);
  });

  it('CID entry — at the confirming close', () => {
    const { trades } = runDrt(bars, { ...P, model: 'cid' });
    expect(trades).toHaveLength(1);
    expect(trades[0].i).toBe(31);
    expect(trades[0].entry).toBe(98.6);
    expect(trades[0].how).toBe('target');
  });

  it('Entry 2 — 50DRT only after a close above it; here the DRH comes first, so no trade', () => {
    const { ranges, trades } = runDrt(bars, { ...P, model: '50' });
    expect(ranges[0].entry).toBeCloseTo(100, 9);
    expect(ranges[0].armed).toBe(true);
    expect(ranges[0].dead).toBe('target first');
    expect(trades).toHaveLength(0);
  });

  it('50DRT with the stop at the 25DRT is a 2R trade', () => {
    const { ranges } = runDrt(bars, { ...P, model: '50', stop50: '25' });
    const r = ranges[0];
    expect((r.target - r.entry) / (r.entry - r.stop)).toBeCloseTo(2, 9);
  });

  it('is symmetric: the mirrored chart gives the same short trade', () => {
    const { ranges, trades } = runDrt(mirror, P);
    expect(ranges).toHaveLength(1);
    expect(ranges[0].dir).toBe(-1);
    expect(ranges[0].hi).toBeCloseTo(104, 9);
    expect(ranges[0].lo).toBeCloseTo(96, 9);
    expect(trades).toHaveLength(1);
    expect(trades[0].r).toBeCloseTo(runDrt(bars, P).trades[0].r, 9);
  });

  it('no range when the high is not a relative equal high and equal highs are required', () => {
    expect(runDrt(bars, { ...P, requireEqual: true }).ranges).toHaveLength(0);
  });

  it('step 3 SMT: the range counts only when the correlated market holds its low', () => {
    // Peer = same chart, but its drop stops at 97.3 — it does NOT take its own 97 low (divergence).
    const holds = bars.map((b, i) => (i >= 27 && i <= 30 ? { ...b, l: Math.max(b.l, 97.3), c: Math.max(b.c, 97.4), o: Math.max(b.o, 97.4) } : b));
    const withSmt = runDrt(bars, { ...P, smt: true }, holds);
    expect(withSmt.ranges).toHaveLength(1);
    expect(withSmt.ranges[0].smt).toBe(true);
    // Peer takes its low too → no divergence → no range when SMT is required; flagged false when it is not.
    expect(runDrt(bars, { ...P, smt: true }, bars).ranges).toHaveLength(0);
    expect(runDrt(bars, P, bars).ranges[0].smt).toBe(false);
    // No peer data → SMT cannot be checked → no range when required.
    expect(runDrt(bars, { ...P, smt: true }).ranges).toHaveLength(0);
  });

  it('no confirmation without a close through the 25DRT', () => {
    // Cap every close below the 25DRT (98) after the raid.
    const capped = bars.map((b, i) => (i >= 29 ? { ...b, c: Math.min(b.c, 97.9), h: Math.min(b.h, 97.95), o: Math.min(b.o, 97.9) } : b));
    expect(runDrt(capped, P).ranges).toHaveLength(0);
  });

  it('strategy detector: forming limit at the 25DRT after the close through, then triggered on the fill bar', () => {
    const det = SMC_DETECTORS.find((d) => d.id === 'ict_drt_type2')!;
    expect(det).toBeDefined();
    // 60 flat bars in front so the detector has its minimum history (80); indices shift by 60.
    const pad: SBar[] = Array.from({ length: 60 }, (_, i) => ({ t: -(60 - i) * 3_600_000, o: 100, h: 100.5, l: 99.5, c: 100, v: 1 }));
    const all: SBar[] = [...pad, ...bars.map((b) => ({ ...b, v: 1 }))];
    const ctx = (n: number): SetupContext => ({ symbol: 'TEST', venue: 'test', tfMs: 3_600_000, bars: all.slice(0, n), tick: 0.001, tz: 'UTC' });
    const p = { k: 2, requireEqual: false };
    expect(det.detect(ctx(60 + 31), p)).toHaveLength(0); // bar 30: not confirmed yet
    const forming = det.detect(ctx(60 + 32), p); // bar 31 closed through the 25DRT
    expect(forming).toHaveLength(1);
    expect(forming[0].state).toBe('forming');
    expect(forming[0].dir).toBe('long');
    expect(forming[0].entry.type).toBe('limit');
    expect(forming[0].entry.price).toBeCloseTo(98, 3);
    expect(forming[0].stop).toBeLessThan(96);
    expect(forming[0].targets).toEqual([104]);
    expect(forming[0].reasons.join(' ')).toMatch(/UNPROVEN|not tested|Tested/);
    const trig = det.detect(ctx(60 + 34), p); // bar 33 filled
    expect(trig).toHaveLength(1);
    expect(trig[0].state).toBe('triggered');
    expect(trig[0].id).toBe(forming[0].id);
    expect(det.detect(ctx(60 + 35), p)).toHaveLength(0);
  });

  it('no look-ahead: every prefix sees the same ranges and fills as the full run', () => {
    let s = 7;
    const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
    const walk: DrtBar[] = [];
    let px = 100;
    for (let i = 0; i < 4000; i++) {
      const o = px;
      const c = o + rnd() * 2;
      walk.push({ t: i, o, c, h: Math.max(o, c) + Math.abs(rnd()), l: Math.min(o, c) - Math.abs(rnd()) });
      px = c;
    }
    for (const model of ['cid', '25', '50'] as const) {
      const q = { ...DEFAULT_DRT, model, requireEqual: false };
      const full = runDrt(walk, q);
      expect(full.ranges.length).toBeGreaterThan(8);
      expect(full.trades.length).toBeGreaterThan(3);
      for (const n of [500, 1000, 2000, 3000, 3500]) {
        const part = runDrt(walk.slice(0, n), q);
        const key = (r: { defI: number; lo: number; hi: number; dir: number }) => `${r.dir}:${r.defI}:${r.lo}:${r.hi}`;
        expect(part.ranges.map(key)).toEqual(full.ranges.filter((r) => r.defI < n).map(key));
        expect(part.trades.map((t) => t.i)).toEqual(full.trades.filter((t) => t.i < n).map((t) => t.i));
        for (const t of part.trades.filter((x) => x.how !== 'open')) {
          const f = full.trades.find((x) => x.i === t.i)!;
          expect(f.r).toBeCloseTo(t.r, 9);
        }
      }
    }
  });
});

type OHLC = [number, number, number, number];
const mkBars = (raw: OHLC[]): DrtBar[] => raw.map(([o, h, l, c], i) => ({ t: i * 3_600_000, o, h, l, c }));
const flat = (n: number, px: number): OHLC[] => Array.from({ length: n }, () => [px, px + 0.5, px - 0.5, px] as OHLC);
const walk = (n: number, seed: number): DrtBar[] => {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) - 0.5;
  const out: DrtBar[] = [];
  let px = 100;
  for (let i = 0; i < n; i++) {
    const o = px;
    const c = o + rnd() * 2;
    out.push({ t: i * 3_600_000, o, c, h: Math.max(o, c) + Math.abs(rnd()), l: Math.min(o, c) - Math.abs(rnd()) });
    px = c;
  }
  return out;
};

const contChart = (): DrtBar[] =>
  mkBars([
      ...flat(20, 101),
      [101, 102, 100.8, 101.8],
      [101.8, 103, 101.5, 102.6], // 21 previous high 103
      [102.6, 102.8, 101.5, 101.7],
      [101.7, 102, 100.5, 100.8],
      [100.8, 101, 100, 100.4], // 24 swing low 100
      [100.4, 102.5, 100.2, 102.2],
      [102.2, 104, 102, 103.8],
      [103.8, 105, 103.5, 104.2], // 27 new high 105 sweeps 103 = DRH
      [104.2, 104.5, 102.5, 102.8],
      [102.8, 103, 101, 101.3],
      [101.3, 101.5, 99.5, 99.8], // 30 close below 100 = structure break
      [99.8, 100, 98, 98.4], // 31 DRL extends to 98
      [98.4, 99.5, 98.2, 99.3],
      [99.3, 101, 99.1, 100.8],
      [100.8, 101.8, 100.5, 100.9], // 34 retrace to the 50DRT 101.5 → short
      [100.9, 101, 99.5, 99.7],
      [99.7, 99.8, 97.9, 98.1], // 36 DRL 98 reached
      ...flat(6, 98),
  ]);

describe('DRT — concepts from the lessons', () => {
  it('Type 2: relative equal highs (double top) at the origin, raid below the old low, close through the 25DRT', () => {
    const E = mkBars([
      ...flat(20, 100),
      [99.5, 99.8, 97, 98], // 20 old low 97
      [98, 99, 98, 98.5],
      [98.5, 99.5, 98.5, 99.2],
      [99.2, 101, 99, 100.8],
      [100.8, 104, 100.5, 103.5], // 24 top 1
      [103.5, 103.6, 102, 102.3],
      [102.3, 102.5, 101.5, 102.1],
      [102.1, 104.05, 101.8, 103.6], // 27 top 2 — relative equal high
      [103.6, 103.7, 101, 101.2],
      [101.2, 101.5, 99, 99.3],
      [99.3, 99.5, 96.5, 97.2], // 30 raid
      [97.2, 97.5, 96, 96.8], // 31 DRL 96
      [96.8, 97.8, 96.5, 97.6],
      [97.6, 99, 97.4, 98.6], // 33 close through the 25DRT
      ...flat(6, 98.6),
    ]);
    const { ranges } = runDrt(E, { ...DEFAULT_DRT, k: 2 });
    expect(DEFAULT_DRT.requireEqual).toBe(true);
    expect(ranges).toHaveLength(1);
    expect(ranges[0].hi).toBe(104.05);
    expect(ranges[0].lo).toBe(96);
    expect(ranges[0].defI).toBe(33);
    expect(ranges[0].trigger).toBe('raid');
  });

  it('step 2 "rebalance": the drop into the rally\'s fair value gap starts the range', () => {
    // In the main chart the rally leaves bullish FVGs 99.5–100.5 (bars 22 → 24) and 101–102 (bars 23 → 25);
    // bar 26 trades into both — the upper one is filled first.
    // (The drop also leaves bearish FVGs that the later rally trades into — short candidates; only the long is checked.)
    const reb = runDrt(bars, { ...P, step2: 'rebalance' }).ranges.filter((r) => r.dir === 1);
    expect(reb).toHaveLength(1);
    expect(reb[0].trigger).toBe('rebalance');
    expect(reb[0].raided).toBe(102);
    expect(reb[0].sweepI).toBe(26);
    expect(reb[0].lo).toBe(96);
    expect(reb[0].hi).toBe(104);
    expect(runDrt(bars, { ...P, step2: 'raid' }).ranges[0].trigger).toBe('raid');
  });

  it('Type 1 continuation: high sweeps the last high, close breaks the low, short the 50DRT retrace, target the DRL', () => {
    const C = contChart();
    const { ranges, trades } = runDrtContinuation(C, { ...DEFAULT_DRT_CONT, k: 2 });
    const r = ranges.find((x) => x.dir === -1)!;
    expect(r.profile).toBe('continuation');
    expect(r.sweepI).toBe(27);
    expect(r.defI).toBe(30);
    expect(r.raided).toBe(103);
    expect(r.hi).toBe(105);
    expect(r.lo).toBe(98);
    expect(trades).toHaveLength(1);
    expect(trades[0].dir).toBe(-1);
    expect(trades[0].i).toBe(34);
    expect(trades[0].entry).toBeCloseTo(101.5, 9);
    expect(trades[0].how).toBe('target');
    expect(trades[0].exitI).toBe(36);
    // Without the sweep of the previous high there is no Type 1 range... with it switched off the same leg still counts.
    expect(runDrtContinuation(C, { ...DEFAULT_DRT_CONT, k: 2, sweep: false }).trades.some((t) => t.i === 34)).toBe(true);
    // A 75DRT entry is never reached here (101.5 was the top of the retrace).
    expect(runDrtContinuation(C, { ...DEFAULT_DRT_CONT, k: 2, level: '75' }).trades).toHaveLength(0);
  });

  it('strategy detector, continuation profile: forming limit at the 50DRT, triggered on the retrace', () => {
    const det = SMC_DETECTORS.find((d) => d.id === 'ict_drt_type2')!;
    const pad: SBar[] = Array.from({ length: 60 }, (_, i) => ({ t: -(60 - i) * 3_600_000, o: 101, h: 101.5, l: 100.5, c: 101, v: 1 }));
    const all: SBar[] = [...pad, ...contChart().map((b) => ({ ...b, v: 1 }))];
    const ctx = (n: number): SetupContext => ({ symbol: 'TEST', venue: 'test', tfMs: 3_600_000, bars: all.slice(0, n), tick: 0.001, tz: 'UTC' });
    const p = { k: 2, profile: 'continuation' };
    const forming = det.detect(ctx(60 + 34), p); // bar 33 closed: leg 105 → 98, waiting for the 50DRT 101.5
    expect(forming).toHaveLength(1);
    expect(forming[0].state).toBe('forming');
    expect(forming[0].dir).toBe('short');
    expect(forming[0].entry.price).toBeCloseTo(101.5, 3);
    expect(forming[0].targets).toEqual([98]);
    expect(forming[0].stop).toBeGreaterThan(105);
    const trig = det.detect(ctx(60 + 35), p); // bar 34 filled
    expect(trig).toHaveLength(1);
    expect(trig[0].state).toBe('triggered');
    expect(trig[0].id).toBe(forming[0].id);
  });

  it('HTF bias uses only completed HTF bars (no look-ahead) and filters the trade direction', () => {
    const W = walk(4000, 11);
    const full = drtHtfBias(W, 4);
    for (const n of [333, 1000, 2001, 3500]) expect(Array.from(drtHtfBias(W.slice(0, n), 4))).toEqual(Array.from(full.slice(0, n)));
    expect(new Set(full)).toEqual(new Set([-1, 0, 1]));
    const all = runDrt(W, { ...DEFAULT_DRT, requireEqual: false });
    const filt = runDrt(W, { ...DEFAULT_DRT, requireEqual: false, htf: 4 });
    expect(filt.ranges.length).toBeGreaterThan(0);
    expect(filt.ranges.length).toBeLessThan(all.ranges.length);
    for (const r of filt.ranges) expect(full[r.defI]).toBe(r.dir);
  });

  it('continuation and rebalance: no look-ahead on a random walk', () => {
    const W = walk(4000, 5);
    const key = (r: { defI: number; dir: number; sweepI: number }) => `${r.dir}:${r.defI}:${r.sweepI}`;
    for (const run of [
      (x: DrtBar[]) => runDrtContinuation(x, DEFAULT_DRT_CONT),
      (x: DrtBar[]) => runDrtContinuation(x, { ...DEFAULT_DRT_CONT, level: '75', target: 'ext', htf: 4 }),
      (x: DrtBar[]) => runDrt(x, { ...DEFAULT_DRT, step2: 'either', requireEqual: false }),
    ]) {
      const full = run(W);
      expect(full.trades.length).toBeGreaterThan(3);
      for (const n of [700, 1800, 3300]) {
        const part = run(W.slice(0, n));
        expect(part.ranges.map(key)).toEqual(full.ranges.filter((r) => r.defI < n).map(key));
        expect(part.trades.map((t) => t.i)).toEqual(full.trades.filter((t) => t.i < n).map((t) => t.i));
        for (const t of part.trades.filter((x) => x.how !== 'open')) expect(full.trades.find((x) => x.i === t.i)!.r).toBeCloseTo(t.r, 9);
      }
    }
  });
});

describe('DRT status (chart layer + scanner)', () => {
  const st = (n: number) => drtStatus(runDrt(bars.slice(0, n), P), n, P.expiry, 10);
  it('setup after the close through the 25DRT, in trade after the fill, recent after the target', () => {
    expect(st(31).kind).toBe('none'); // bar 30: not confirmed
    const setup = st(32); // bar 31 closed through the 25DRT
    expect(setup.kind).toBe('setup');
    expect(setup.barsAgo).toBe(0);
    expect(setup.range!.entry).toBeCloseTo(98, 9);
    expect(setup.range!.originI).toBe(24); // the DRH bar: where the box starts
    const trade = st(35); // filled on bar 33, target not yet reached
    expect(trade.kind).toBe('trade');
    expect(trade.barsAgo).toBe(1);
    const recent = st(bars.length); // target on bar 36
    expect(recent.kind).toBe('recent');
    expect(recent.trade!.how).toBe('target');
    expect(drtStatus(runDrt(bars, P), bars.length, P.expiry, 2).kind).toBe('none');
  });
  it('continuation: the leg origin is the sweeping high', () => {
    const C = contChart();
    const s = drtStatus(runDrtContinuation(C.slice(0, 34), { ...DEFAULT_DRT_CONT, k: 2 }), 34, DEFAULT_DRT_CONT.expiry);
    expect(s.kind).toBe('setup');
    expect(s.range!.originI).toBe(27);
    expect(s.range!.entry).toBeCloseTo(101.5, 9);
  });
});
