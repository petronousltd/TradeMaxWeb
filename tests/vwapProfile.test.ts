import { describe, expect, it } from 'vitest';
import type { LevelVolume } from '../src/core/types';
import { VolumeProfile } from '../src/core/volumeProfile';
import { sessionVwap } from '../src/indicators/library';
import {
  profileLevels,
  rrBoxes,
  rrScan,
  vpEma,
  rrStats,
  runVwapProfile,
  sessionProfile,
  vpSessionIds,
  vpSessionSpec,
  VP_RR_DEFAULTS,
  VWAP_PROFILE_DEFAULTS,
  type RrBar,
  type VpBar,
} from '../src/indicators/vwapProfile';
import { loadVwapProfileUi, sigmaLabel } from '../src/ui/vwapProfileMount';

const H = 3_600_000;
const D0 = Date.UTC(2026, 10, 2); // Mon 2 Nov 2026 00:00 UTC

const lv = (entries: Array<[number, number]>): Map<number, LevelVolume> => new Map(entries.map(([r, v]) => [r, { bid: v / 2, ask: v / 2 }]));

describe('sessionVwap', () => {
  it('computes the volume-weighted mean and σ, reset per session', () => {
    // Session A: prices 10 (v=1) and 20 (v=3) → VWAP 17.5, σ² = (100 + 1200)/4 − 17.5² = 325 − 306.25 = 18.75.
    const r = sessionVwap([10, 20, 50], [1, 3, 2], ['A', 'A', 'B'], 1);
    expect(r.vwap[0]).toBe(10);
    expect(r.sd[0]).toBe(0);
    expect(r.vwap[1]).toBeCloseTo(17.5, 12);
    expect(r.sd[1]).toBeCloseTo(Math.sqrt(18.75), 12);
    expect(r.upper[1]).toBeCloseTo(17.5 + Math.sqrt(18.75), 12);
    expect(r.lower[1]).toBeCloseTo(17.5 - Math.sqrt(18.75), 12);
    // New session: starts over.
    expect(r.vwap[2]).toBe(50);
    expect(r.sd[2]).toBe(0);
  });

  it('scales the band with the multiplier and skips bars outside any session', () => {
    const r = sessionVwap([10, 20, 30, 40], [1, 1, 5, 1], ['A', 'A', undefined, 'A'], 2);
    expect(r.vwap[1]).toBe(15);
    expect(r.upper[1]).toBeCloseTo(15 + 2 * 5, 12);
    expect(r.lower[1]).toBeCloseTo(15 - 2 * 5, 12);
    expect(r.vwap[2]).toBeNaN();
    // After a gap the same key restarts (RTH day after the overnight).
    expect(r.vwap[3]).toBe(40);
  });

  it('waits for volume before printing', () => {
    const r = sessionVwap([10, 12], [0, 2], ['A', 'A']);
    expect(r.vwap[0]).toBeNaN();
    expect(r.vwap[1]).toBe(12);
  });
});

describe('profile POC / VAH / VAL', () => {
  it('expands the value area from the POC to the heavier side (CBOT)', () => {
    // rows 100..106; total 100 → 70% = 70.
    const vols: Array<[number, number]> = [
      [100, 5],
      [101, 10],
      [102, 20],
      [103, 30],
      [104, 15],
      [105, 12],
      [106, 8],
    ];
    const p = sessionProfile([{ start: 0, high: 0, low: 0, close: 0, volume: 100, levels: lv(vols) }], 0.25);
    const L = profileLevels(p, 0.25, 1, 0.7)!;
    // POC 103 (30) → 102 (20 > 15) = 50 → 104 (15 > 10) = 65 → 105 (12 > 10) = 77 ≥ 70.
    expect(L.poc).toBe(103 * 0.25);
    expect(L.val).toBe(102 * 0.25);
    expect(L.vah).toBe(105 * 0.25);
    expect(L.total).toBe(100);
    expect(L.enclosed).toBeCloseTo(0.77, 12);
  });

  it('spreads bar volume over high–low when the bar has no footprint', () => {
    // 1.00–1.04 on a 0.01 row: 5 rows × 2 each; a second bar puts 6 more on 1.02.
    const bars: VpBar[] = [
      { start: 0, high: 1.04, low: 1.0, close: 1.02, volume: 10 },
      { start: 1, high: 1.02, low: 1.02, close: 1.02, volume: 6 },
    ];
    const p = sessionProfile(bars, 0.01);
    expect(p.total).toBeCloseTo(16, 12);
    expect(p.rows.get(102)!.bid + p.rows.get(102)!.ask).toBeCloseTo(8, 12);
    expect(p.rows.get(100)!.bid + p.rows.get(100)!.ask).toBeCloseTo(2, 12);
    const L = profileLevels(p, 0.01, 1, 0.7)!;
    expect(L.poc).toBe(1.02);
    // 8 → +1.03 (tie goes up) = 10 → +1.04 (tie goes up) = 12 ≥ 11.2.
    expect(L.vah).toBe(1.04);
    expect(L.val).toBe(1.02);
  });

  it('bins several rows per profile row', () => {
    const p = sessionProfile(
      [
        {
          start: 0,
          high: 0,
          low: 0,
          close: 0,
          volume: 0,
          levels: lv([
            [100, 1],
            [101, 1],
            [102, 9],
            [103, 9],
            [104, 1],
            [105, 1],
          ]),
        },
      ],
      1,
      2,
    );
    // bins: 50 = 2, 51 = 18, 52 = 2 → POC bin 51 (rows 102..103) holds 18/22 ≥ 70%.
    const L = profileLevels(p, 1, 2, 0.7)!;
    expect(L.poc).toBe(102.5);
    expect(L.val).toBe(102);
    expect(L.vah).toBe(103);
  });

  it('returns undefined for an empty profile', () => {
    expect(profileLevels(new VolumeProfile(), 1)).toBeUndefined();
  });
});

describe('sessions', () => {
  it('UTC days, RTH windows and the feed session', () => {
    const utc = vpSessionSpec('utc', { tz: 'America/New_York', sessionStart: '18:00' }, { tz: 'UTC', start: '00:00', hours: 24 });
    expect(vpSessionIds([D0 + 23 * H, D0 + 25 * H], utc)).toEqual(['2026-11-02', '2026-11-03']);
    const rth = vpSessionSpec('rth', { tz: 'UTC', sessionStart: '00:00' }, { tz: 'UTC', start: '00:00', hours: 24 });
    // 09:30 ET = 14:30 UTC in November (EST); 16:00 ET = 21:00 UTC.
    const ids = vpSessionIds([D0 + 14 * H, D0 + 14.5 * H, D0 + 20.9 * H, D0 + 21 * H], rth);
    expect(ids[0]).toBeUndefined();
    expect(ids[1]).toBeDefined();
    expect(ids[1]).toBe(ids[2]);
    expect(ids[3]).toBeUndefined();
    const feed = vpSessionSpec('feed', { tz: 'America/New_York', sessionStart: '18:00' }, { tz: 'UTC', start: '00:00', hours: 24 });
    // 17:59 ET and 18:00 ET belong to different trade dates.
    const [a, b] = vpSessionIds([D0 + 22 * H + 59 * 60_000, D0 + 23 * H], feed);
    expect(a).not.toBe(b);
  });
});

describe('runVwapProfile', () => {
  it('finds the current and the previous session with their levels and a session-anchored VWAP', () => {
    const spec = vpSessionSpec('utc', { tz: 'UTC', sessionStart: '00:00' }, { tz: 'UTC', start: '00:00', hours: 24 });
    const bars: VpBar[] = [];
    // Day 1: two bars around 100; day 2: three bars around 110 (no footprint → spread over high–low).
    for (const [h, px] of [
      [10, 100],
      [11, 101],
    ])
      bars.push({
        start: D0 + h * H,
        high: px + 0.5,
        low: px - 0.5,
        close: px,
        volume: 10,
      });
    for (const [h, px] of [
      [34, 110],
      [35, 111],
      [36, 110],
    ])
      bars.push({
        start: D0 + h * H,
        high: px + 0.5,
        low: px - 0.5,
        close: px,
        volume: 10,
      });
    const r = runVwapProfile(bars, spec, 0.5, {
      mult: 1,
      valueAreaPct: 70,
      rowsPerBin: 1,
    });
    expect(r.current?.id).toBe('2026-11-03');
    expect(r.previous?.id).toBe('2026-11-02');
    expect(r.current?.i0).toBe(2);
    expect(r.current?.i1).toBe(4);
    expect(r.previous?.i0).toBe(0);
    expect(r.previous?.partial).toBe(true);
    expect(r.live).toBe(true);
    // VWAP restarts on day 2: the first bar's VWAP is its own typical price.
    expect(r.vwap[2]).toBeCloseTo(110, 12);
    expect(r.vwap[4]).toBeCloseTo((110 + 111 + 110) / 3, 12);
    // 109.5–110.5, 110.5–111.5, 109.5–110.5: only 110.5 is inside all three bars.
    expect(r.current!.levels!.poc).toBe(110.5);
    expect(r.previous!.levels!.val).toBeGreaterThanOrEqual(99.5);
    expect(r.previous!.levels!.vah).toBeLessThanOrEqual(101.5);
  });

  it('labels the band with its multiplier', () => {
    expect(sigmaLabel(1, 1)).toBe('+1σ');
    expect(sigmaLabel(1.5, -1)).toBe('−1.5σ');
  });
});

describe('rrBoxes (1:1 RR box on the best setups)', () => {
  // One session, levels from VWAP / bands only (VAH/VAL/POC and the previous session switched off),
  // row 0.1 → tolerance 0.2, stop buffer 0.2.
  const bar = (open: number, high: number, low: number, close: number, k: number): RrBar => ({ start: D0 + k * 60_000, open, high, low, close, volume: 10 });
  const run = (bars: RrBar[], vwap: number, upper: number, lower: number, rr: Partial<typeof VP_RR_DEFAULTS> = {}) =>
    rrBoxes(bars, { ids: bars.map(() => 'A'), vwap: bars.map(() => vwap), upper: bars.map(() => upper), lower: bars.map(() => lower) }, 0.1, VWAP_PROFILE_DEFAULTS, {
      ...VP_RR_DEFAULTS,
      mode: 'rejection',
      minConfluence: 2,
      useVa: false,
      usePrev: false,
      ...rr,
    });
  const quiet = bar(100.5, 100.6, 100.3, 100.4, 0);
  // Wicks into VWAP 100 + −σ 99.9 (stacked) and closes up at 101.
  const longSetup = bar(100.5, 101.1, 99.95, 101, 1);

  const scan = (bars: RrBar[], vwap: number, upper: number, lower: number, rr: Partial<typeof VP_RR_DEFAULTS> = {}, sd?: number) =>
    rrScan(
      bars,
      { ids: bars.map(() => 'A'), vwap: bars.map(() => vwap), upper: bars.map(() => upper), lower: bars.map(() => lower), ...(sd !== undefined ? { sd: bars.map(() => sd) } : {}) },
      0.1,
      VWAP_PROFILE_DEFAULTS,
      { ...VP_RR_DEFAULTS, mode: 'rejection', minConfluence: 2, useVa: false, usePrev: false, ...rr },
    );

  it('rules checker: every rule passes on an A+ candle, and says which rule fails otherwise', () => {
    const ok = scan([quiet, longSetup], 100, 110, 99.9).check!;
    const [long, short] = ok;
    expect(long.dir).toBe(1);
    expect(long.ok).toBe(true);
    expect(long.rules.map((r) => r.id)).toEqual(['side', 'free', 'touch', 'close', 'conf', 'risk', 'room']);
    expect(short.ok).toBe(false);
    // Longs switched off: the long side fails only on "side".
    const off = scan([quiet, longSetup], 100, 110, 99.9, { longs: false }).check![0];
    expect(off.ok).toBe(false);
    expect(off.rules.filter((r) => !r.pass).map((r) => r.id)).toEqual(['side']);
    // A level in the way of the target fails "room"; a 1σ = 0.5 cap fails "risk" (risk 1.3).
    expect(
      scan([quiet, longSetup], 100, 102, 99.9)
        .check![0].rules.filter((r) => !r.pass)
        .map((r) => r.id),
    ).toEqual(['room']);
    expect(
      scan([quiet, longSetup], 100, 110, 99.9, {}, 0.5)
        .check![0].rules.filter((r) => !r.pass)
        .map((r) => r.id),
    ).toEqual(['risk']);
    expect(scan([quiet, longSetup], 100, 110, 99.9, {}, 0.5).boxes).toHaveLength(0);
  });

  it('counts confluence by independent source (VAH = POC on one profile is one level)', () => {
    // VWAP + −σ = two independent sources; without VWAP the band alone is one source, below the 2 needed.
    expect(scan([quiet, longSetup], 100, 110, 99.9).boxes[0].levels.sort()).toEqual(['VWAP', '−σ']);
    expect(scan([quiet, longSetup], 100, 110, 99.9, { useVwap: false }).boxes).toHaveLength(0);
  });

  it('performance: win rate, net R, profit factor, drawdown, streaks, by side and by levels', () => {
    const box = (dir: 1 | -1, outcome: 'win' | 'loss' | 'open', end: number, levels = ['VAL', '−σ']) => ({ dir, i: end - 1, end, entry: 0, stop: 0, target: 0, levels, outcome });
    const st = rrStats([box(1, 'win', 1), box(1, 'loss', 2), box(-1, 'loss', 3, ['VAH']), box(-1, 'win', 4, ['VAH']), box(1, 'win', 5), box(1, 'open', 6)], 1);
    expect(st.trades).toBe(6);
    expect(st.open).toBe(1);
    expect(st.wins).toBe(3);
    expect(st.losses).toBe(2);
    expect(st.winRate).toBeCloseTo(0.6, 12);
    expect(st.netR).toBe(1);
    expect(st.profitFactor).toBe(1.5);
    expect(st.avgR).toBeCloseTo(0.2, 12);
    expect(st.equity).toEqual([1, 0, -1, 0, 1]);
    expect(st.maxDrawdownR).toBe(2);
    expect(st.longestWinStreak).toBe(2);
    expect(st.longestLossStreak).toBe(2);
    expect(st.bySide.long).toMatchObject({ wins: 2, losses: 1, netR: 1 });
    expect(st.bySide.short).toMatchObject({ wins: 1, losses: 1, netR: 0 });
    expect(st.byLevels[0]).toMatchObject({ key: 'VAL + −σ', wins: 2, losses: 1, netR: 1 });
    expect(rrStats([], 1).winRate).toBeNaN();
  });

  it('takes a long at stacked support: entry = close, stop beyond the wick, target 1R, then wins', () => {
    const boxes = run([quiet, longSetup, bar(101, 102.4, 101, 102.2, 2)], 100, 110, 99.9);
    expect(boxes).toHaveLength(1);
    const b = boxes[0];
    expect(b.dir).toBe(1);
    expect(b.i).toBe(1);
    expect(b.entry).toBe(101);
    expect(b.stop).toBeCloseTo(99.7, 10); // min(99.95, 100, 99.9) − 0.2
    expect(b.target).toBeCloseTo(102.3, 10); // 101 + 1.3
    expect(b.levels.sort()).toEqual(['VWAP', '−σ']);
    expect(b.outcome).toBe('win');
    expect(b.end).toBe(2);
  });

  it('marks a loss on the stop (stop first when one bar hits both)', () => {
    expect(run([quiet, longSetup, bar(101, 101.2, 99.6, 99.8, 2)], 100, 110, 99.9)[0].outcome).toBe('loss');
    expect(run([quiet, longSetup, bar(101, 102.5, 99.6, 101, 2)], 100, 110, 99.9)[0].outcome).toBe('loss');
    expect(run([quiet, longSetup], 100, 110, 99.9)[0].outcome).toBe('open');
  });

  it('lets the user switch longs or shorts off', () => {
    expect(run([quiet, longSetup], 100, 110, 99.9, { longs: false })).toHaveLength(0);
    expect(run([quiet, longSetup], 100, 110, 99.9, { shorts: false })).toHaveLength(1);
    // Mirror: wick up into VWAP 100 + +σ 100.1 and close down at 99 → short; switched off → none.
    const shortSetup = bar(99.5, 100.05, 98.9, 99, 1);
    const s = run([quiet, shortSetup], 100, 100.1, 90);
    expect(s).toHaveLength(1);
    expect(s[0].dir).toBe(-1);
    expect(s[0].stop).toBeCloseTo(100.3, 10); // max(100.05, 100, 100.1) + 0.2
    expect(s[0].target).toBeCloseTo(97.7, 10); // 99 − 1.3
    expect(run([quiet, shortSetup], 100, 100.1, 90, { shorts: false })).toHaveLength(0);
  });

  it('only the best: needs stacked levels and a clear path to the target', () => {
    // −σ far below: VWAP alone is one level < 2.
    expect(run([quiet, longSetup], 100, 110, 95)).toHaveLength(0);
    expect(run([quiet, longSetup], 100, 110, 95, { minConfluence: 1 })).toHaveLength(1);
    // +σ at 102 sits between the entry (101) and the target (102.3): skipped unless the room check is off.
    expect(run([quiet, longSetup], 100, 102, 99.9)).toHaveLength(0);
    expect(run([quiet, longSetup], 100, 102, 99.9, { requireRoom: false })).toHaveLength(1);
  });

  it('keeps one box at a time and scales the target with the reward : risk', () => {
    const again = bar(100.6, 101.1, 99.95, 101, 2);
    expect(run([quiet, longSetup, again], 100, 110, 99.9)).toHaveLength(1);
    expect(run([quiet, longSetup], 100, 110, 99.9, { rr: 2 })[0].target).toBeCloseTo(103.6, 10);
  });
});

describe('rrScan limit mode (the volume-profile retest: limit at the level → next level, 1:1)', () => {
  // The chart: levels −σ 4096.5 (the "POC" the order rests at), VWAP 4101.5 above, +σ 4106.5; row 0.1.
  const bar = (open: number, high: number, low: number, close: number, k: number): RrBar => ({ start: D0 + k * 60_000, open, high, low, close, volume: 10 });
  const scan = (bars: RrBar[], rr: Partial<typeof VP_RR_DEFAULTS> = {}) =>
    rrScan(bars, { ids: bars.map(() => 'A'), vwap: bars.map(() => 4101.5), upper: bars.map(() => 4106.5), lower: bars.map(() => 4096.5) }, 0.1, VWAP_PROFILE_DEFAULTS, {
      ...VP_RR_DEFAULTS,
      useVa: false,
      usePrev: false,
      ...rr,
    });
  const above = bar(4104, 4104.5, 4102.5, 4103, 0); // closes above every level below it: the longs are armed
  // Opens under VWAP (no fill there), trades down into −σ 4096.5: the buy limit fills.
  const pullback = bar(4100, 4100.5, 4096.4, 4098, 1);

  it('defaults to the limit mode', () => {
    expect(VP_RR_DEFAULTS.mode).toBe('limit');
  });

  it('long: buy limit at the level, TP one row in front of the next level, SL mirrored (the chart’s 4096.5 / 4101.4 / 4091.6)', () => {
    const boxes = scan([above, pullback, bar(4098, 4101.6, 4097, 4101, 2)]).boxes;
    expect(boxes).toHaveLength(1);
    const b = boxes[0];
    expect(b.kind).toBe('limit');
    expect(b.dir).toBe(1);
    expect(b.i).toBe(1);
    expect(b.entry).toBe(4096.5);
    expect(b.target).toBeCloseTo(4101.4, 9);
    expect(b.stop).toBeCloseTo(4091.6, 9);
    expect(b.levels).toEqual(['−σ']);
    expect(b.targetLevel).toBe('VWAP');
    expect(b.outcome).toBe('win');
    expect(b.end).toBe(2);
  });

  it('needs price on the far side first, and the fill bar touching the stop is a loss', () => {
    // The previous close is below −σ: no long armed there.
    expect(scan([bar(4095, 4096, 4094, 4095, 0), bar(4096.8, 4097, 4096.4, 4096.9, 1)], { shorts: false }).boxes).toHaveLength(0);
    // Fills at 4096.5 and the same bar runs to 4091.5 (≤ SL 4091.6).
    const b = scan([above, bar(4100, 4100.5, 4091.5, 4092, 1)]).boxes[0];
    expect(b.outcome).toBe('loss');
    expect(b.end).toBe(1);
  });

  it('short: sell limit at the level from below, TP in front of the next level down; switched off → none', () => {
    const below = bar(4099, 4100, 4098.5, 4099.5, 0); // under VWAP 4101.5
    const rally = bar(4100.5, 4101.6, 4100.2, 4101, 1); // trades up into VWAP
    const s = scan([below, rally, bar(4101, 4101.2, 4096.5, 4097, 2)], { longs: false }).boxes;
    expect(s).toHaveLength(1);
    expect(s[0].dir).toBe(-1);
    expect(s[0].entry).toBe(4101.5);
    expect(s[0].target).toBeCloseTo(4096.6, 9); // −σ 4096.5 + 1 row
    expect(s[0].stop).toBeCloseTo(4106.4, 9);
    expect(s[0].outcome).toBe('win');
    expect(scan([below, rally], { shorts: false }).boxes).toHaveLength(0);
  });

  it('rules checker shows the order to rest now (both sides) and why one is not A+', () => {
    const [long, short] = scan([above]).check!;
    // Close 4103: the nearest level below is VWAP 4101.5 → TP 4106.4 (in front of +σ), SL 4096.6.
    expect(long.ok).toBe(true);
    expect(long.plan).toMatchObject({ entry: 4101.5, level: 'VWAP', targetLevel: '+σ' });
    expect(long.plan!.target).toBeCloseTo(4106.4, 9);
    expect(long.plan!.stop).toBeCloseTo(4096.6, 9);
    expect(long.rules.map((r) => r.id)).toEqual(['side', 'free', 'armed', 'conf', 'target', 'zone', 'risk']);
    // Above the price: +σ 4106.5, next level down VWAP → TP 4101.6, SL 4111.4.
    expect(short.ok).toBe(true);
    expect(short.plan).toMatchObject({ entry: 4106.5, level: '+σ', targetLevel: 'VWAP' });
    // A target closer than the minimum distance fails "target".
    const near = scan([above], { minRewardRows: 100 }).check![0];
    expect(near.ok).toBe(false);
    expect(near.rules.filter((r) => !r.pass).map((r) => r.id)).toEqual(['target']);
  });
});

describe('EMA 9 / 20 lines', () => {
  const closes = (xs: number[]) => xs.map((close) => ({ close }));

  it('seeds with the SMA of the first closes, then α = 2 / (len + 1)', () => {
    // 1..10, EMA 3: SMA(1,2,3) = 2 at index 2, then 0.5·x + 0.5·prev = 3, 4, … 9.
    const e = vpEma(closes([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 3);
    expect(e[0]).toBeNaN();
    expect(e[1]).toBeNaN();
    expect(e.slice(2)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('matches the textbook recursion for 9 and 20', () => {
    let x = 7;
    const px = Array.from({ length: 80 }, () => 100 + ((x = (x * 48271) % 2147483647) / 2147483647) * 10);
    for (const len of [9, 20]) {
      const e = vpEma(closes(px), len);
      const a = 2 / (len + 1);
      let ref = px.slice(0, len).reduce((s, v) => s + v, 0) / len;
      expect(e[len - 2]).toBeNaN();
      expect(e[len - 1]).toBeCloseTo(ref, 10);
      for (let i = len; i < px.length; i++) {
        ref = a * px[i] + (1 - a) * ref;
        expect(e[i]).toBeCloseTo(ref, 10);
      }
    }
  });

  it('a period below 1 gives no line', () => {
    expect(vpEma(closes([1, 2, 3]), 0).every(Number.isNaN)).toBe(true);
  });

  it('settings saved before the EMAs existed still load, with EMA 9 / 20 on', () => {
    const g = globalThis as unknown as { localStorage?: unknown };
    const prev = g.localStorage;
    g.localStorage = { getItem: () => JSON.stringify({ on: true, p: { mult: 2, valueAreaPct: 70, rowsPerBin: 1 }, vwapColor: '#123456' }), setItem: () => {} };
    try {
      const s = loadVwapProfileUi();
      expect(s.on).toBe(true);
      expect(s.p.mult).toBe(2);
      expect(s.vwapColor).toBe('#123456');
      expect([s.ema1On, s.ema1Len, s.ema2On, s.ema2Len]).toEqual([true, 9, true, 20]);
    } finally {
      g.localStorage = prev;
    }
  });
});
