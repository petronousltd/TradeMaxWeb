import { describe, expect, it } from 'vitest';
import { strategyOfText } from '../src/notify/rules';
import { PBD_DEFAULTS, pbdLocal, pbdStats, runPbdRanges, type PbdBar, type PbdTrade } from '../src/indicators/pbdRanges';
import { pbdRangesScanBars } from '../src/indicators/pbdRangesScan';
import { loadPbdRangesUi, PBD_CLAIM } from '../src/ui/pbdRangesMount';

const M = 15 * 60_000;
/** 08:00 in Berlin (winter, UTC+1). */
const T0 = Date.UTC(2026, 0, 13, 7, 0);
/** Small test zone: 12-bar ranges, ATR(5), 8-bar impulse look-back. */
const Q = { atrLen: 5, minBars: 12, maxWidthAtr: 2.5, impulseBars: 8 };
type B4 = [number, number, number, number];

/** 10 bars climbing 89 → 98 (the P move), then 12 bars ranging 99–101 with 3 touches of each edge, then `after`. */
function series(after: B4[] = [], t0 = T0): PbdBar[] {
  const raw: B4[] = [];
  for (let j = 0; j < 10; j++) raw.push([88 + j, 89 + j + 0.2, 88 + j - 0.2, 89 + j]);
  for (let k = 0; k < 12; k++) raw.push(k % 4 === 0 ? [99.8, 100, 99, 99.6] : k % 4 === 2 ? [100.2, 101, 100, 100.4] : [100, 100.4, 99.6, 100]);
  raw.push(...after);
  return raw.map(([o, h, l, c], i) => ({ t: t0 + i * M, o, h, l, c }));
}
/** Upside down (200 − price): a P becomes a b, longs become shorts. */
const mirror = (bars: PbdBar[]): PbdBar[] => bars.map((b) => ({ t: b.t, o: 200 - b.o, h: 200 - b.l, l: 200 - b.h, c: 200 - b.c }));
const BREAKOUT: B4[] = [
  [100.4, 101.6, 100.3, 101.5],
  [101.5, 101.6, 100.9, 101.2],
  [101.2, 102, 101.1, 101.9],
];
const RECLAIM: B4[] = [
  [100.4, 101.6, 100.3, 100.8],
  [100.8, 100.9, 98.9, 99.2],
  [99.2, 101, 99, 100.9],
];

describe('P·b·D Ranges zones', () => {
  it('finds the range after the move up: a P with 3 touches of each edge, confirmed on the 12th bar', () => {
    const r = runPbdRanges(series(), Q);
    expect(r.zones).toHaveLength(1);
    const z = r.zones[0];
    expect(z).toMatchObject({ lo: 99, hi: 101, iStart: 10, iConf: 21, shape: 'P', lowTouches: 3, highTouches: 3 });
    expect(z.origin).toBeCloseTo(89.8, 9);
    expect(r.now.state).toBe('in');
    expect(r.now.buyLimit).toBeCloseTo(99.3, 9);
    expect(r.now.sellLimit).toBeCloseTo(100.7, 9);
    expect(runPbdRanges(series().slice(0, 21), Q).zones).toHaveLength(0);
  });

  it('a range after a move down is a b; needs the touches', () => {
    expect(runPbdRanges(mirror(series()), Q).zones[0].shape).toBe('b');
    expect(runPbdRanges(series(), { ...Q, touches: 4 }).zones).toHaveLength(0);
  });

  it('skips a zone finished in the evening', () => {
    expect(runPbdRanges(series([], Date.UTC(2026, 0, 13, 15, 0)), Q).zones).toHaveLength(0);
    expect(pbdLocal(Date.UTC(2026, 6, 1, 16, 0), 'Europe/Berlin').min).toBe(18 * 60);
  });
});

describe('P·b·D Ranges trades', () => {
  it('range trade: buy limit at the low band, target the other side', () => {
    const r = runPbdRanges(series([[100, 100.2, 99.2, 99.8], [99.8, 100.8, 99.7, 100.6]]), Q);
    const t = r.trades[0];
    expect(t).toMatchObject({ kind: 'range', dir: 1, iEntry: 22, status: 'target', iExit: 23 });
    expect(t.entry).toBeCloseTo(99.3, 9);
    expect(t.stop0).toBeCloseTo(98.7, 9);
    expect(t.target).toBeCloseTo(100.7, 9);
    expect(t.r).toBeCloseTo(1.4 / 0.6, 6);
  });

  it('no range fill on a bar that gaps open through the zone (the limit would sit beyond its own stop)', () => {
    const r = runPbdRanges(series([[103, 103.5, 100.6, 102.8]]), Q);
    expect(r.trades).toHaveLength(0);
    expect(r.now.state).toBe('up');
  });

  it('confirmed breakout: close outside, pullback to the edge, close above the breakout candle; P → measured move', () => {
    const r = runPbdRanges(series(BREAKOUT), { ...Q, range: false });
    expect(r.trades).toHaveLength(1);
    const t = r.trades[0];
    expect(t).toMatchObject({ kind: 'breakout', dir: 1, iEntry: 24, entry: 101.9, status: 'open', tp1: undefined });
    expect(t.stop0).toBeCloseTo(100.6, 9);
    expect(t.target).toBeCloseTo(101 + 10.2, 9);
    // No pullback → no trade.
    const fast = runPbdRanges(series([BREAKOUT[0], [101.5, 102.5, 101.4, 102.4]]), { ...Q, range: false });
    expect(fast.trades).toHaveLength(0);
  });

  it('false break: back inside → the other way; first target the far side, then break-even', () => {
    const r = runPbdRanges(series(RECLAIM), { ...Q, range: false });
    const t = r.trades[0];
    expect(t).toMatchObject({ kind: 'reclaim', dir: -1, iEntry: 22, entry: 100.8, tp1: 99, target: 97, tp1Hit: true, status: 'be', exit: 100.8 });
    expect(t.stop0).toBeCloseTo(101.9, 9);
    expect(t.pnl).toBeCloseTo(0.3 * 1.8, 9);
    expect(r.zones[0].endWhy).toBe('false break, short');
    // Mirror: a false break below a b zone is a long.
    expect(runPbdRanges(mirror(series(RECLAIM)), { ...Q, range: false }).trades[0]).toMatchObject({ kind: 'reclaim', dir: 1 });
  });

  it('skips a setup without a target at 1:minRr', () => {
    const r = runPbdRanges(series(RECLAIM), { ...Q, range: false, minRr: 20 });
    expect(r.trades).toHaveLength(0);
    expect(r.skips[0]).toMatchObject({ kind: 'reclaim', dir: -1 });
  });

  it('stops for the day after maxLossesDay losses', () => {
    const loss: B4 = [100, 100.2, 98.5, 99.5];
    expect(runPbdRanges(series([loss, loss, loss]), { ...Q, maxLossesDay: 1 }).trades).toHaveLength(1);
    const two = runPbdRanges(series([loss, loss, loss]), { ...Q, maxLossesDay: 2 });
    expect(two.trades).toHaveLength(2);
    expect(two.trades.every((t) => t.status === 'stop' && t.r === -1)).toBe(true);
    expect(two.now.lossesToday).toBe(2);
  });

  it('has no look-ahead', () => {
    const bars = series([...BREAKOUT, [101.9, 104, 101.8, 103.8]]);
    const full = runPbdRanges(bars, { ...Q, range: false }).trades[0];
    const part = runPbdRanges(bars.slice(0, 25), { ...Q, range: false }).trades[0];
    expect(part).toMatchObject({ iEntry: full.iEntry, entry: full.entry, stop0: full.stop0, target: full.target, status: 'open' });
  });

  it('stats: win rate, PF in R and the longest losing run', () => {
    const mk = (r: number) => ({ r, status: r > 0 ? 'target' : 'stop', kind: 'range' }) as PbdTrade;
    const s = pbdStats([mk(-1), mk(-1), mk(2), mk(-1), mk(-1), mk(-1), mk(3)]);
    expect(s).toMatchObject({ trades: 7, maxLossRun: 3, sumR: 0 });
    expect(s.pfR).toBeCloseTo(1, 9);
    expect(s.winRate).toBeCloseTo(2 / 7, 9);
  });
});

describe('P·b·D Ranges scan + settings', () => {
  it('setup → armed → triggered', () => {
    const P = { ...Q, range: false };
    const s = pbdRangesScanBars(series(), P);
    expect(s).toMatchObject({ rank: 5 });
    expect(s.stage).toMatch(/^setup · P zone/);
    const a = pbdRangesScanBars(series(BREAKOUT.slice(0, 2)), P);
    expect(a).toMatchObject({ rank: 6, dir: 1 });
    expect(a.stage).toMatch(/^armed · P zone broken up, pulled back/);
    expect(pbdRangesScanBars(series(BREAKOUT), P)).toMatchObject({ stage: 'triggered · in trade', rank: 7, dir: 1 });
  });
  it('counts its alerts as PbD Ranges', () => {
    expect(strategyOfText('PbD Ranges scan · DAX 15m · LONG triggered · in trade')).toBe('PbD Ranges');
    expect(strategyOfText('PbD Ranges · FDXM · BUY @ 1 · SL 0 · TP 4')).toBe('PbD Ranges');
  });
  it('loads the defaults (the interview numbers)', () => {
    expect(loadPbdRangesUi().p).toEqual(PBD_DEFAULTS);
    expect(PBD_DEFAULTS).toMatchObject({ touches: 3, minRr: 3, maxLossesDay: 3, tz: 'Europe/Berlin' });
    expect(PBD_CLAIM.maxRun).toBe(15);
  });
});
