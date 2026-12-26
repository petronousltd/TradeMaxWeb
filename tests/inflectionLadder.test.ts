import { describe, expect, it } from 'vitest';
import type { Bar } from '../src/indicators/barTools';
import { LADDER_DEFAULTS, LADDER_OLDER_TF, type LadderParams, ladderTag, runInflectionLadder } from '../src/indicators/inflectionLadder';
import { planFromText, strategyOfText } from '../src/notify/rules';
import { loadTool } from '../src/ui/chartTool';
import { inflectionAlertText, LADDER_GROUPS, LADDER_UI, ladderAlertText } from '../src/ui/inflectionLadderMount';

const M = 60_000, D = 86_400_000;
/** 18:00 New York in winter = 23:00 UTC. */
const T0 = Date.UTC(2026, 11, 8, 23, 0);
type C = [o: number, h: number, l: number, c: number];
/** One bar before 18:00 that closes at 10,000, then the day's bars: levels 10,000 · 10,030 · 10,060 · 10,075. */
const day = (list: C[], p: Partial<LadderParams> = {}) =>
  runInflectionLadder([[9990, 10_001, 9989, 10_000] as C, ...list].map(([o, h, l, c], k): Bar => ({ t: T0 + (k - 1) * M, o, h, l, c, v: 1 })), { ...LADDER_DEFAULTS, ...p }, 'cme');
const seen = (r: ReturnType<typeof day>) => r.reversals.map((q) => [q.i, q.dir, ladderTag(q.level)]);

describe('Inflection Ladder: levels', () => {
  it('start at 18:00 New York from the last close, in winter and summer; at 00:00 UTC for coins', () => {
    const r = day([[10_005, 10_010, 10_004, 10_006]]);
    expect(r.days).toHaveLength(1);
    expect(r.days[0]).toMatchObject({ from: 1, to: 1 });
    r.days[0].levels.forEach((l, k) => expect(l.p).toBeCloseTo([10_000, 10_030, 10_060, 10_075][k], 6));
    const starts = (t0: number, kind: 'utc' | 'cme') => {
      const b = Array.from({ length: 48 }, (_, k): Bar => ({ t: t0 + k * 3_600_000, o: 1, h: 1, l: 1, c: 1, v: 1 }));
      return runInflectionLadder(b, LADDER_DEFAULTS, kind).days.map((d) => new Date(b[d.from].t).getUTCHours());
    };
    expect(starts(Date.UTC(2026, 11, 8, 12), 'cme')).toEqual([23, 23]);
    expect(starts(Date.UTC(2026, 6, 8, 12), 'cme')).toEqual([22, 22]);
    expect(starts(Date.UTC(2026, 11, 8, 12), 'utc')).toEqual([0, 0]);
  });
  it('typed anchor and mirror', () => {
    const r = day([[10_005, 10_010, 10_004, 10_006]], { anchor: 20_000, mirror: true });
    expect(r.days).toHaveLength(2);
    expect(r.days[1].levels.map(ladderTag)).toEqual(['G', 'R', 'W', 'Y', 'R−', 'W−', 'Y−']);
    expect(r.days[1].levels[4].p).toBeCloseTo(19_940, 6);
  });
});

describe('Inflection Ladder: a history that starts inside the day', () => {
  const F = LADDER_OLDER_TF;
  const k = (t: number, o: number, h: number, l: number, c: number): Bar => ({ t, o, h, l, c, v: 1 });
  /** The day before closes at 10,000; the new day touches the red line (10,030) before the chart begins. */
  const older = [k(T0 - F, 9990, 10_001, 9989, 10_000), k(T0, 10_005, 10_032, 10_004, 10_020), k(T0 + F, 10_020, 10_022, 10_015, 10_018), k(T0 + 2 * F, 10_018, 10_090, 10_010, 10_018)];
  const chart = [k(T0 + 2 * F, 10_018, 10_031, 10_016, 10_020), k(T0 + 2 * F + M, 10_020, 10_061, 10_019, 10_040)];
  it('takes the close before the day, and the lines already touched, from older candles', () => {
    expect(runInflectionLadder(chart, LADDER_DEFAULTS, 'cme').days).toHaveLength(0);
    const r = runInflectionLadder(chart, LADDER_DEFAULTS, 'cme', older);
    expect(r.days).toHaveLength(1);
    r.days[0].levels.forEach((l, i) => expect(l.p).toBeCloseTo([10_000, 10_030, 10_060, 10_075][i], 6));
    // Red was touched earlier, so its later touch is not a first one. The last older candle overlaps the chart and is not used.
    expect(r.days[0].levels.map((l) => l.hit)).toEqual([undefined, -1, 1, undefined]);
    expect(r.reversals.map((q) => [q.i, q.dir, ladderTag(q.level)])).toEqual([[1, -1, 'W']]);
  });
  it('without a day before in them there is nothing to draw', () => {
    expect(runInflectionLadder(chart, LADDER_DEFAULTS, 'cme', older.slice(1)).days).toHaveLength(0);
  });
});

describe('Inflection Ladder: reversals', () => {
  const p = { infl: false };
  const start: C = [10_005, 10_010, 10_004, 10_006];
  it('bearish from below, bullish from above, with the distance', () => {
    expect(seen(day([start, [10_006, 10_031, 10_006, 10_027]], p))).toEqual([[2, -1, 'R']]);
    expect(seen(day([start, [10_006, 10_031, 10_006, 10_029]], p))).toEqual([]);
    expect(seen(day([start, [10_006, 10_031, 10_006, 10_029]], { ...p, reject: 0 }))).toEqual([[2, -1, 'R']]);
    expect(seen(day([start, [10_006, 10_007, 9_999, 10_005]], p))).toEqual([[2, 1, 'G']]);
  });
  it('a first touch without a reversal uses the line up, unless every touch counts', () => {
    const list: C[] = [start, [10_006, 10_031, 10_006, 10_029], [10_029, 10_031, 10_020, 10_021]];
    expect(day(list, p).days[0].levels[1].hit).toBe(2);
    expect(seen(day(list, p))).toEqual([]);
    expect(seen(day(list, { ...p, first: false }))).toEqual([[3, -1, 'R']]);
  });
  it('one bar can turn at two lines; a new day starts fresh', () => {
    expect(seen(day([start, [10_006, 10_061, 10_006, 10_020]], p))).toEqual([[2, -1, 'R'], [2, -1, 'W']]);
  });
});

describe('Inflection Ladder: inflection marks', () => {
  const quiet: C = [10_004, 10_006, 10_002, 10_005];
  const f = (last: C, p: Partial<LadderParams> = {}) => day([quiet, quiet, quiet, last], { lookback: 3, ...p }).inflections;
  it('new high, red close and a long upper wick; the mirror for lows', () => {
    expect(f([10_005, 10_009, 10_003, 10_004])).toEqual([{ i: 4, dir: -1 }]);
    expect(f([10_004, 10_006, 9_999, 10_005])).toEqual([{ i: 4, dir: 1 }]);
    expect(f([10_005, 10_006, 10_003, 10_004], { wick: 0.1 })).toEqual([{ i: 4, dir: -1 }]);
  });
  it('refuses a lower high, a short wick, a big body, a flat bar and a short history', () => {
    expect(f([10_005, 10_005.9, 10_003, 10_004], { wick: 0 })).toEqual([]);
    expect(f([10_008, 10_009, 10_003, 10_004])).toEqual([]);
    expect(f([10_005, 10_009, 10_003, 10_005])).toEqual([]);
    expect(f([10_005, 10_009, 10_003, 10_004], { lookback: 5 })).toEqual([]);
    expect(f([10_005, 10_009, 10_003, 10_004], { infl: false })).toEqual([]);
    const b = Array.from({ length: 30 }, (_, k): Bar => ({ t: T0 + k * M, o: 4, h: 6, l: 2, c: 5, v: 1 }));
    b.push({ t: T0 + 30 * M, o: 5, h: 9, l: 3, c: 4, v: 1 });
    const at = (body: number) => runInflectionLadder(b, { ...LADDER_DEFAULTS, lookback: 3, body }, 'cme').inflections.filter((x) => x.i === 30).length;
    expect([at(0), at(0.5), at(0.1)]).toEqual([1, 1, 0]);
  });
});

it('Inflection Ladder: never repaints', () => {
  let s = 5, p = 10_000;
  const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const b = Array.from({ length: 6000 }, (_, i): Bar => {
    const o = p, c = o + (rnd() - 0.5) * 8;
    p = c;
    return { t: T0 + i * M, o, h: Math.max(o, c) + rnd() * 3, l: Math.min(o, c) - rnd() * 3, c, v: 1 };
  });
  const all = runInflectionLadder(b, { ...LADDER_DEFAULTS, mirror: true }, 'cme');
  expect(all.days.length).toBeGreaterThan(2);
  expect(all.reversals.length).toBeGreaterThan(3);
  expect(all.inflections.length).toBeGreaterThan(20);
  expect(b[all.days[0].from].t - T0).toBe(D);
  for (const n of [1700, 3333]) {
    const r = runInflectionLadder(b.slice(0, n), { ...LADDER_DEFAULTS, mirror: true }, 'cme');
    expect(seen(r)).toEqual(seen(all).filter((x) => (x[0] as number) < n));
    expect(r.inflections).toEqual(all.inflections.filter((x) => x.i < n));
  }
});

it('Inflection Ladder: settings and alerts', () => {
  expect(LADDER_GROUPS.flatMap((g) => g[1].map((f) => f.k as string)).sort()).toEqual(Object.keys(LADDER_UI).filter((k) => k !== 'enabled').sort());
  expect(loadTool(JSON.stringify(LADDER_UI), LADDER_UI, LADDER_GROUPS)).toEqual(LADDER_UI);
  const [r] = day([[10_005, 10_010, 10_004, 10_006], [10_006, 10_031, 10_006, 10_027]]).reversals;
  const text = ladderAlertText(r, 'NQ', (v) => v.toFixed(2));
  expect(text).toBe('Inflection Ladder · bearish reversal at the red line 10030.00 · NQ');
  for (const t of [text, inflectionAlertText(1, 'NQ', '10000')]) {
    expect(strategyOfText(t)).toBe('Inflection Ladder');
    expect(planFromText(t)).toBeUndefined();
  }
});
