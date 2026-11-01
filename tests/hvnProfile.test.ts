import { describe, expect, it } from 'vitest';
import { FootprintBar, PriceGrid } from '../src/core/types';
import { buildProfile, detectHvn, HvnDetectParams, HvnEngine, HvnParams, mondayOf, periodKey, smoothProfile } from '../src/indicators/hvnProfile';
import { defaultHvnSettings, mergeHvnSettings } from '../src/ui/hvnProfileMount';

const MIN = 60_000;
const grid = new PriceGrid(1);
const UTC = { tz: 'UTC', sessionStart: '00:00' };
const NY = { tz: 'America/New_York', sessionStart: '18:00' };

/** Bar with row → volume (split half bid / half ask); low/high from the rows unless given. */
function bar(start: number, rows: Record<number, number>, o: { low?: number; high?: number; approx?: boolean } = {}): FootprintBar {
  const levels = new Map<number, { bid: number; ask: number }>();
  let vol = 0;
  for (const [r, v] of Object.entries(rows)) {
    levels.set(Number(r), { bid: v / 2, ask: v / 2 });
    vol += v;
  }
  const keys = [...levels.keys()];
  const low = o.low ?? Math.min(...keys);
  const high = o.high ?? Math.max(...keys);
  return { start, open: low, high, low, close: high, volume: vol, delta: 0, maxDelta: 0, minDelta: 0, trades: 1, levels, approx: o.approx };
}

const det = (p: Partial<HvnDetectParams> = {}): HvnDetectParams => ({ thresholdPct: 50, sensitivity: 50, minClusterRows: 1, gapRows: 0, smoothPasses: 0, ...p });
const params = (p: Partial<HvnParams> = {}): HvnParams => ({ timeframe: '5m', thresholdPct: 60, sensitivity: 0, minClusterRows: 2, gapRows: 1, smoothPasses: 0, graceBars: 2, maxBarsBack: 100_000, ...p });

describe('smoothing', () => {
  it('3-tap average with edge handling, repeated', () => {
    expect([...smoothProfile([0, 0, 9, 0, 0], 1)]).toEqual([0, 3, 3, 3, 0]);
    expect([...smoothProfile([0, 0, 9, 0, 0], 2)]).toEqual([1.5, 2, 3, 2, 1.5]);
    expect([...smoothProfile([3, 0], 1)]).toEqual([1.5, 1.5]);
    expect([...smoothProfile([4, 5], 0)]).toEqual([4, 5]);
  });
  it('preserves total volume shape: plateau survives, spike flattens', () => {
    const s = smoothProfile([0, 0, 10, 0, 0, 5, 5, 5, 5, 5, 0], 3);
    expect(s[7]).toBeGreaterThan(s[2]);
  });
});

describe('threshold and clustering', () => {
  const raw = [1, 1, 10, 10, 10, 1, 1, 9, 9, 1];
  it('rows ≥ threshold % of max form clusters', () => {
    const c = detectHvn(raw, det());
    expect(c.map((x) => [x.lo, x.hi])).toEqual([
      [2, 4],
      [7, 8],
    ]);
    expect(detectHvn(raw, det({ thresholdPct: 95 })).map((x) => [x.lo, x.hi])).toEqual([[2, 4]]);
  });
  it('gap tolerance merges clusters separated by small gaps', () => {
    expect(detectHvn(raw, det({ gapRows: 1 })).length).toBe(2); // gap is 2 rows
    expect(detectHvn(raw, det({ gapRows: 2 })).map((x) => [x.lo, x.hi])).toEqual([[2, 8]]);
  });
  it('minimum cluster size drops thin clusters, after gap merging', () => {
    expect(detectHvn(raw, det({ minClusterRows: 3 })).map((x) => [x.lo, x.hi])).toEqual([[2, 4]]);
    const spikes = [10, 1, 10];
    expect(detectHvn(spikes, det({ minClusterRows: 2 }))).toEqual([]);
    expect(detectHvn(spikes, det({ minClusterRows: 2, gapRows: 1 })).map((x) => [x.lo, x.hi])).toEqual([[0, 2]]);
  });
  it('cluster sensitivity splits runs at deep valleys; split parts are not re-merged', () => {
    const r = [10, 10, 6, 10, 10];
    expect(detectHvn(r, det({ sensitivity: 50 })).length).toBe(1); // 40 % dip < 50 % required
    expect(detectHvn(r, det({ sensitivity: 0 })).length).toBe(1);
    expect(detectHvn(r, det({ sensitivity: 70, gapRows: 5 })).map((x) => [x.lo, x.hi])).toEqual([
      [0, 1],
      [2, 4],
    ]);
  });
  it('smoothing turns a ragged plateau into one cluster', () => {
    const ragged = [0, 0, 10, 2, 10, 2, 10, 0, 0];
    expect(detectHvn(ragged, det({ thresholdPct: 60 })).length).toBe(3);
    expect(detectHvn(ragged, det({ thresholdPct: 60, smoothPasses: 2 })).length).toBe(1);
  });
  it('empty / flat-zero profiles give nothing', () => {
    expect(detectHvn([], det())).toEqual([]);
    expect(detectHvn([0, 0, 0], det())).toEqual([]);
  });
});

describe('POC inside the cluster', () => {
  it('POC is the highest RAW row of each cluster, not the global POC', () => {
    const raw = [2, 10, 12, 10, 2, 2, 2, 9, 15, 8, 2];
    const c = detectHvn(raw, det({ thresholdPct: 55, smoothPasses: 1 }));
    expect(c.length).toBe(2);
    for (const x of c) {
      expect(x.poc).toBeGreaterThanOrEqual(x.lo);
      expect(x.poc).toBeLessThanOrEqual(x.hi);
      expect(raw[x.poc]).toBe(Math.max(...raw.slice(x.lo, x.hi + 1)));
    }
    expect(c[0].poc).toBe(2);
    expect(c[1].poc).toBe(8);
  });
  it('buildProfile is dense, sums bid+ask, flags approx', () => {
    const p = buildProfile([bar(0, { 10: 2, 12: 4 }), bar(MIN, { 12: 1, 13: 1 }, { approx: true })])!;
    expect(p.minRow).toBe(10);
    expect([...p.vols]).toEqual([2, 0, 5, 1]);
    expect(p.pocRow).toBe(12);
    expect(p.approx).toBe(true);
    expect(buildProfile([bar(0, { 10: 1 })])!.approx).toBe(false);
  });
});

describe('period bucketing', () => {
  const t = (iso: string) => Date.parse(iso);
  it('fixed timeframes are epoch-aligned', () => {
    const cases: Array<[Parameters<typeof periodKey>[1], string, string]> = [
      ['1m', '2024-01-02T10:00:59.999Z', '2024-01-02T10:01:00Z'],
      ['5m', '2024-01-02T10:04:59Z', '2024-01-02T10:05:00Z'],
      ['15m', '2024-01-02T10:14:59Z', '2024-01-02T10:15:00Z'],
      ['30m', '2024-01-02T10:29:59Z', '2024-01-02T10:30:00Z'],
      ['1h', '2024-01-02T10:59:59Z', '2024-01-02T11:00:00Z'],
      ['4h', '2024-01-02T11:59:59Z', '2024-01-02T12:00:00Z'],
    ];
    for (const [tf, before, after] of cases) {
      expect(periodKey(t(before), tf, UTC)).not.toBe(periodKey(t(after), tf, UTC));
      expect(periodKey(t(after), tf, UTC)).toBe(periodKey(t(after) + 1000, tf, UTC));
    }
    expect(periodKey(t('2024-01-02T08:00:00Z'), '4h', UTC)).toBe(periodKey(t('2024-01-02T11:59:00Z'), '4h', UTC));
  });
  it('Day uses the local calendar date of the session tz', () => {
    // New York is UTC-5 in January.
    expect(periodKey(t('2024-01-02T04:59:00Z'), 'day', NY)).toBe('D:2024-01-01');
    expect(periodKey(t('2024-01-02T05:00:00Z'), 'day', NY)).toBe('D:2024-01-02');
    // DST (UTC-4 in July).
    expect(periodKey(t('2024-07-02T03:59:00Z'), 'day', NY)).toBe('D:2024-07-01');
    expect(periodKey(t('2024-07-02T04:00:00Z'), 'day', NY)).toBe('D:2024-07-02');
  });
  it('Session follows the session start in the tz (18:00 ET opens the next trade date)', () => {
    expect(periodKey(t('2024-01-02T22:59:00Z'), 'session', NY)).toBe('S:2024-01-02'); // 17:59 ET
    expect(periodKey(t('2024-01-02T23:00:00Z'), 'session', NY)).toBe('S:2024-01-03'); // 18:00 ET
    expect(periodKey(t('2024-01-02T23:59:00Z'), 'session', UTC)).toBe('S:2024-01-02');
  });
  it('Week is the Monday of the trade date; Sunday-evening open belongs to the new week', () => {
    expect(mondayOf('2024-01-07')).toBe('2024-01-01'); // Sunday
    expect(mondayOf('2024-01-08')).toBe('2024-01-08');
    expect(periodKey(t('2024-01-05T21:00:00Z'), 'week', NY)).toBe('W:2024-01-01'); // Fri 16:00 ET
    expect(periodKey(t('2024-01-07T23:00:00Z'), 'week', NY)).toBe('W:2024-01-08'); // Sun 18:00 ET → Mon trade date
    expect(periodKey(t('2024-01-07T22:00:00Z'), 'week', NY)).toBe('W:2024-01-01'); // Sun 17:00 ET, before the open
    // Plain UTC calendar week.
    expect(periodKey(t('2024-01-07T23:59:00Z'), 'week', UTC)).toBe('W:2024-01-01');
    expect(periodKey(t('2024-01-08T00:00:00Z'), 'week', UTC)).toBe('W:2024-01-08');
  });
  it('engine groups bars into consecutive periods', () => {
    const e = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params({ timeframe: '5m' }) });
    const bars = Array.from({ length: 16 }, (_, i) => bar(i * MIN, { 100: 1, 101: 2 }));
    e.update(bars);
    expect(e.periods.map((p) => p.bars)).toEqual([5, 5, 5]);
    expect(e.periods[1].startTs).toBe(5 * MIN);
    expect(e.periods[1].endTs).toBe(10 * MIN);
    expect(e.live()!.bars).toBe(1);
  });
});

/** Period A (bars 0-4, 5m) has an HVN at rows 100-104; later bars are scripted for touches. */
function scenario(): FootprintBar[] {
  const hvnRows = { 95: 1, 96: 1, 97: 1, 100: 10, 101: 12, 102: 15, 103: 12, 104: 10, 108: 1, 109: 1 };
  const a = Array.from({ length: 5 }, (_, i) => bar(i * MIN, hvnRows));
  return [
    ...a,
    bar(5 * MIN, { 101: 1, 102: 1, 103: 1 }), // k=1: inside the zone, within grace 2
    bar(6 * MIN, { 110: 1, 120: 1 }), // k=2: away
    bar(7 * MIN, { 104: 1, 108: 1 }), // k=3: touches row 104
    bar(8 * MIN, { 110: 1, 111: 1 }),
    bar(9 * MIN, { 110: 1, 111: 1 }),
    bar(10 * MIN, { 130: 1 }),
  ];
}

describe('extension until touched', () => {
  it('touches inside the grace window are ignored; the first later touch closes the zone', () => {
    const e = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params({ graceBars: 2 }) });
    e.update(scenario());
    const z = e.periods[0].zones;
    expect(z.length).toBe(1);
    expect([z[0].loRow, z[0].hiRow, z[0].pocRow]).toEqual([100, 104, 102]);
    expect(z[0].endTs).toBe(5 * MIN);
    expect(z[0].touchIdx).toBe(7);
    expect(z[0].touchTs).toBe(7 * MIN);
  });
  it('grace 0 closes on the first bar after the period', () => {
    const e = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params({ graceBars: 0 }) });
    e.update(scenario());
    expect(e.periods[0].zones[0].touchIdx).toBe(5);
  });
  it('untouched zones stay open', () => {
    const e = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params({ graceBars: 10 }) });
    e.update(scenario());
    expect(e.periods[0].zones[0].touchIdx).toBeUndefined();
    expect(e.openZones()).toContain(e.periods[0].zones[0]);
  });
  it('update() reports each touch exactly once', () => {
    const bars = scenario();
    const e = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params({ graceBars: 2 }) });
    const seen: number[] = [];
    for (let k = 1; k <= bars.length; k++) for (const t of e.update(bars.slice(0, k))) seen.push(t.bar.start);
    expect(seen).toEqual([7 * MIN]);
  });
});

describe('no look-ahead', () => {
  it('a period gets zones only after a bar of the next period exists', () => {
    const bars = scenario();
    const e = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params() });
    e.update(bars.slice(0, 5));
    expect(e.periods.length).toBe(0);
    expect(e.live()!.zones).toEqual([]);
    expect(e.live()!.profile!.pocRow).toBe(102);
    e.update(bars.slice(0, 6));
    expect(e.periods.length).toBe(1);
    expect(e.periods[0].zones.length).toBe(1);
  });
  it('zones never depend on bars after their period', () => {
    const bars = scenario();
    const e1 = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params() });
    e1.update(bars.slice(0, 6));
    const e2 = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params() });
    e2.update(bars);
    const strip = (e: HvnEngine) => e.periods[0].zones.map((z) => [z.loRow, z.hiRow, z.pocRow, z.volume]);
    expect(strip(e1)).toEqual(strip(e2));
  });
});

/** Deterministic random walk of footprint bars. */
function randomBars(n: number, seed = 7): FootprintBar[] {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const out: FootprintBar[] = [];
  let mid = 1000;
  for (let i = 0; i < n; i++) {
    mid += Math.round((rnd() - 0.5) * 6);
    const rows: Record<number, number> = {};
    const span = 2 + Math.floor(rnd() * 6);
    for (let r = mid - span; r <= mid + span; r++) rows[r] = Math.round(1 + rnd() * 10 + (r === mid ? 15 : 0));
    out.push(bar(i * MIN, rows, { approx: i < 40 }));
  }
  return out;
}

/** Same bar, but only the lower half of its rows (a forming bar that will grow into `b`). */
function partial(b: FootprintBar): FootprintBar {
  const keys = [...b.levels.keys()].sort((x, y) => x - y);
  const half = keys.slice(0, Math.max(1, Math.ceil(keys.length / 2)));
  const rows: Record<number, number> = {};
  for (const k of half) rows[k] = b.levels.get(k)!.bid * 2;
  return bar(b.start, rows);
}

describe('incremental equals full rebuild', () => {
  const snapshot = (e: HvnEngine) =>
    e.periods.map((p) => ({ key: p.key, bars: p.bars, approx: p.profile?.approx, zones: p.zones.map((z) => ({ id: z.id, lo: z.loRow, hi: z.hiRow, poc: z.pocRow, t: z.touchIdx })) }));

  for (const tf of ['5m', '15m', '1h'] as const) {
    it(`bar-by-bar with growing forming bars (${tf})`, () => {
      const bars = randomBars(400);
      const p = params({ timeframe: tf, thresholdPct: 65, smoothPasses: 2, sensitivity: 60, gapRows: 1, graceBars: 3 });
      const full = new HvnEngine({ grid, barMs: MIN, session: UTC, params: p });
      full.update(bars);
      const inc = new HvnEngine({ grid, barMs: MIN, session: UTC, params: p });
      let touches = 0;
      for (let k = 1; k <= bars.length; k++) {
        touches += inc.update([...bars.slice(0, k - 1), partial(bars[k - 1])]).length;
        touches += inc.update(bars.slice(0, k)).length;
      }
      expect(snapshot(inc)).toEqual(snapshot(full));
      expect(full.periods.some((x) => x.zones.length > 0)).toBe(true);
      expect(touches).toBe(full.periods.flatMap((x) => x.zones).filter((z) => z.touchIdx !== undefined).length);
      expect(inc.live()!.profile!.total).toBe(full.live()!.profile!.total);
    });
  }

  it('rebuild() after reset gives the same result', () => {
    const bars = randomBars(200, 3);
    const e = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params({ timeframe: '15m' }) });
    for (let k = 1; k <= bars.length; k += 7) e.update(bars.slice(0, k));
    e.update(bars);
    const a = snapshot(e);
    e.rebuild(bars);
    expect(snapshot(e)).toEqual(a);
  });

  it('maxBarsBack skips a period cut by the window and prunes old periods', () => {
    const bars = randomBars(100);
    const e = new HvnEngine({ grid, barMs: MIN, session: UTC, params: params({ timeframe: '15m', maxBarsBack: 50 }) });
    e.update(bars);
    // Window starts at bar 50 (inside the 45-59 period): first kept period starts at bar 60.
    expect(e.periods[0].startTs).toBe(60 * MIN);
  });
});

describe('settings', () => {
  it('merge keeps known keys with valid types', () => {
    const m = mergeHvnSettings({ thresholdPct: 55, timeframe: 'bogus', widthMode: 'px', foo: 1, zoneOpacity: 'x' });
    expect(m.thresholdPct).toBe(55);
    expect(m.timeframe).toBe(defaultHvnSettings().timeframe);
    expect(m.widthMode).toBe('px');
    expect(m.zoneOpacity).toBe(defaultHvnSettings().zoneOpacity);
    expect('foo' in m).toBe(false);
  });
});
