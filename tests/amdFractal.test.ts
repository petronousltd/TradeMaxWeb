import { describe, expect, it } from 'vitest';
import { AfBar, afCandles, amdFractalAlertJson, runAmdFractal } from '../src/indicators/amdFractal';
import { amdFractalScanBars } from '../src/indicators/amdFractalScan';
import { AF_PAIRS } from '../src/indicators/amdFractal';
import { afPairLabel, afPairOf, afPairProblem, loadAmdFractalUi } from '../src/ui/amdFractalMount';

const M15 = 15 * 60_000;
const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 16, 0, 0);
type Q = [number, number, number, number];

/** Bars from [o, h, l, c] in sequence. */
const mk = (qs: Q[], t0 = T0, step = M15): AfBar[] => qs.map(([o, h, l, c], i) => ({ t: t0 + i * step, o, h, l, c }));
/** Three warm-up hours, each 100 → 103.5 → 96.5 → 100 (true range 7, so ATR = 7). */
const WARM: Q[] = Array.from({ length: 3 }, () => [
  [100, 103.5, 100, 103.5],
  [103.5, 103.5, 96.5, 96.5],
  [96.5, 100, 96.5, 100],
  [100, 100, 100, 100],
] as Q[]).flat();
// The pack's acceptance hour.
const ACC: Q[] = [
  [100, 101, 99.5, 99.8],
  [99.8, 99.9, 98, 99.5],
  [99.5, 103, 99.4, 102.8],
  [102.8, 103.5, 102, 102.6],
];

describe('AMD Fractal (4 × 15m = 1H)', () => {
  it('builds the 1H from its four 15m segments (acceptance test)', () => {
    const bars = mk([...WARM, ...ACC]);
    const cs = afCandles(bars, M15, H, M15);
    const c = cs[cs.length - 1];
    expect([c.o, c.h, c.l, c.c]).toEqual([100, 103.5, 98, 102.6]);
    expect(c.segs.map((s) => s.n)).toEqual([1, 2, 3, 4]);
    expect(c.complete).toBe(true);
  });

  it('phases go Accumulation → Manipulation ↓ → Distribution and the hour is a Bullish PO3', () => {
    const r = runAmdFractal(mk([...WARM, ...ACC]), M15, H);
    const c = r.candles[r.candles.length - 1];
    expect(c.atr).toBeCloseTo(7, 6);
    expect(c.phases).toEqual(['A', 'MD', 'DU', 'DU']);
    expect(c.cls).toBe('bull');
    expect(c.manSeg).toBe(2);
    expect(c.acc1).toBe(true);
    expect(c.held).toBe(true);
    // Reclaim close 102.8: SL 98 − 0.05×7, TP 100 + 2×2 = 104 → 0.23R, below the 1R minimum.
    expect(c.trade).toBeUndefined();
    expect(c.skip).toMatch(/below 1R/);
  });

  it('never looks ahead: phases on a prefix equal the full run', () => {
    const all = mk([...WARM, ...ACC]);
    const full = runAmdFractal(all, M15, H).candles.at(-1)!;
    for (let k = 1; k <= 4; k++) {
      const part = runAmdFractal(all.slice(0, WARM.length + k), M15, H, {}, M15).candles.at(-1)!;
      expect(part.phases).toEqual(full.phases.slice(0, k));
      expect(part.complete).toBe(k === 4);
      expect(part.cls).toBe(k === 4 ? 'bull' : undefined);
    }
  });

  it('long: exact entry, stop, target and the TP exit', () => {
    const hour: Q[] = [
      [100, 100.5, 99.6, 99.9],
      [99.9, 100.4, 98, 100.3], // sweeps 98 and closes back above the open → long at 100.3
      [100.3, 104.2, 100.1, 104], // reaches TP 104
      [104, 104.1, 103.5, 103.8],
    ];
    const r = runAmdFractal(mk([...WARM, ...hour]), M15, H);
    const c = r.candles.at(-1)!;
    const T = c.trade!;
    const i0 = WARM.length;
    expect(T.dir).toBe(1);
    expect(T.iSig).toBe(i0 + 1);
    expect(T.iFill).toBe(i0 + 1);
    expect(T.entry).toBe(100.3);
    expect(T.sl).toBeCloseTo(97.65, 9);
    expect(T.tp).toBeCloseTo(104, 9);
    expect(T.rr).toBeCloseTo(3.7 / 2.65, 9);
    expect(T.status).toBe('closed');
    expect(T.how).toBe('tp');
    expect(T.iExit).toBe(i0 + 2);
    expect(T.exit).toBeCloseTo(104, 9);
    expect(T.r).toBeCloseTo(3.7 / 2.65, 9);
    expect(r.stats.trades).toBe(1);
    expect(r.stats.winRate).toBe(100);
  });

  it('short mirror: stop hit, a bar touching stop and target counts the stop', () => {
    const hour: Q[] = [
      [100, 100.4, 99.5, 100.1],
      [100.1, 102, 99.6, 99.7], // sweeps 102 and closes back below → short at 99.7
      [99.7, 102.5, 96, 96.5], // touches both the stop (102.35) and the target (96) → stop
      [96.5, 97, 96.2, 96.8],
    ];
    const T = runAmdFractal(mk([...WARM, ...hour]), M15, H).candles.at(-1)!.trade!;
    expect(T.dir).toBe(-1);
    expect(T.entry).toBe(99.7);
    expect(T.sl).toBeCloseTo(102.35, 9);
    expect(T.tp).toBeCloseTo(96, 9);
    expect(T.how).toBe('sl');
    expect(T.r).toBeCloseTo(-1, 9);
  });

  it('time exit at the 1H close when neither level is hit, with costs', () => {
    const hour: Q[] = [
      [100, 100.5, 99.6, 99.9],
      [99.9, 100.4, 98, 100.3],
      [100.3, 101, 100, 100.8],
      [100.8, 101.2, 100.5, 101],
    ];
    const T = runAmdFractal(mk([...WARM, ...hour]), M15, H, { costBps: 10 }).candles.at(-1)!.trade!;
    expect(T.how).toBe('time');
    expect(T.iExit).toBe(WARM.length + 3);
    expect(T.exit).toBe(101);
    expect(T.r).toBeCloseTo(0.7 / 2.65 - (0.001 * 100.3) / 2.65, 9);
  });

  it('retest mode: a limit at the open, filled on the pull-back, then targeted', () => {
    const hour: Q[] = [
      [100, 100.5, 99.6, 99.9],
      [99.9, 100.6, 98, 100.5], // reclaim → limit 100
      [100.5, 100.7, 99.9, 100.4], // trades back to 100 → filled
      [100.4, 104.3, 100.2, 104.1], // TP 104
    ];
    const T = runAmdFractal(mk([...WARM, ...hour]), M15, H, { entryMode: 'retest' }).candles.at(-1)!.trade!;
    expect(T.entry).toBe(100);
    expect(T.iSig).toBe(WARM.length + 1);
    expect(T.iFill).toBe(WARM.length + 2);
    expect(T.how).toBe('tp');
    expect(T.r).toBeCloseTo(4 / 2.35, 9);
  });

  it('retest limit not reached expires at the 1H close', () => {
    const hour: Q[] = [
      [100, 100.5, 99.6, 99.9],
      [99.9, 100.6, 98, 100.5],
      [100.5, 101, 100.2, 100.9],
      [100.9, 101.5, 100.6, 101.2],
    ];
    const r = runAmdFractal(mk([...WARM, ...hour, [101.2, 101.3, 101.1, 101.2]]), M15, H, { entryMode: 'retest' });
    expect(r.candles[r.candles.length - 2].trade!.status).toBe('expired');
  });

  it('works for 1H → 4H on 1H bars (four segments per 4H candle)', () => {
    const bars = mk([...WARM, ...ACC], T0, H);
    const r = runAmdFractal(bars, H, 4 * H);
    const c = r.candles.at(-1)!;
    expect(c.segs).toHaveLength(4);
    expect([c.o, c.h, c.l, c.c]).toEqual([100, 103.5, 98, 102.6]);
    expect(c.cls).toBe('bull');
  });

  it('custom pairing: 30m segments of a 2H candle, and its checks', () => {
    const M30 = 30 * 60_000;
    const bars = mk([...WARM, ...ACC], T0, M30);
    const r = runAmdFractal(bars, M30, 2 * H);
    const c = r.candles.at(-1)!;
    expect(c.segs).toHaveLength(4);
    expect([c.o, c.h, c.l, c.c]).toEqual([100, 103.5, 98, 102.6]);
    expect(c.cls).toBe('bull');
    const ui = { ...loadAmdFractalUi(), pair: AF_PAIRS.length, custom: { ltf: M30, htf: 2 * H } };
    expect(afPairOf(ui)).toEqual([M30, 2 * H]);
    expect(afPairLabel(ui)).toBe('30m → 2H (custom)');
    expect(afPairProblem(M30, 2 * H)).toBe('');
    expect(afPairProblem(45 * 60_000, 2 * H)).toMatch(/not a whole number/);
    expect(afPairProblem(2 * H, H)).toMatch(/larger/);
    expect(afPairOf({ ...ui, pair: 2 })).toEqual([H, 4 * H]);
  });

  it('longs / shorts off and reverse (opposite side, stop and target swapped)', () => {
    const hour: Q[] = [
      [100, 100.5, 99.6, 99.9],
      [99.9, 100.4, 98, 100.3], // long signal 100.3 · SL 97.65 · TP 104
      [100.3, 100.6, 97.5, 97.8], // falls through 97.65
      [97.8, 98, 97.2, 97.5],
    ];
    const bars = mk([...WARM, ...hour]);
    const off = runAmdFractal(bars, M15, H, { longs: false }).candles.at(-1)!;
    expect(off.trade).toBeUndefined();
    expect(off.skip).toBe('longs are off');
    const rev = runAmdFractal(bars, M15, H, { reverse: true, minRR: 0 }).candles.at(-1)!.trade!;
    expect(rev.dir).toBe(-1);
    expect(rev.entry).toBe(100.3);
    expect(rev.sl).toBeCloseTo(104, 9);
    expect(rev.tp).toBeCloseTo(97.65, 9);
    expect(rev.rr).toBeCloseTo(2.65 / 3.7, 9);
    expect(rev.how).toBe('tp');
    expect(rev.r).toBeCloseTo(2.65 / 3.7, 9);
    // Reversed, with the default 1R minimum: 0.72R is skipped; shorts off skips it too.
    expect(runAmdFractal(bars, M15, H, { reverse: true }).candles.at(-1)!.skip).toMatch(/below 1R/);
    expect(runAmdFractal(bars, M15, H, { reverse: true, minRR: 0, shorts: false }).candles.at(-1)!.skip).toBe('shorts are off');
    // Reverse with no target: stop = the PO3 stop distance mirrored, target = the PO3 stop.
    const rc = runAmdFractal(bars, M15, H, { reverse: true, tpMode: 'close' }).candles.at(-1)!.trade!;
    expect(rc.sl).toBeCloseTo(100.3 + 2.65, 9);
    expect(rc.tp).toBeCloseTo(97.65, 9);
  });

  it('scanner row and alert JSON', () => {
    const live: Q[] = [
      [100, 100.5, 99.6, 99.9],
      [99.9, 100.4, 98, 100.3],
    ];
    const bars = mk([...WARM, ...live]);
    const hit = amdFractalScanBars(bars, M15, H);
    expect(hit.rank).toBe(7);
    expect(hit.dir).toBe(1);
    expect(hit.stage).toMatch(/in trade/);
    const c = runAmdFractal(bars, M15, H).candles.at(-1)!;
    const j = JSON.parse(amdFractalAlertJson('PO3_LONG', c, 'X', '15m', '1H', T0));
    expect(j).toMatchObject({ event: 'PO3_LONG', side: 'buy', entry: 100.3, o: 100 });
  });
});
