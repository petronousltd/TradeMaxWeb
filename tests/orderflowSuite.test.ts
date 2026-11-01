import { describe, expect, it } from 'vitest';
import { FootprintAggregator } from '../src/core/footprint';
import { FootprintBar, PriceGrid, Side, Trade } from '../src/core/types';
import {
  autoRoundStep,
  bubbleRadius,
  defaultSuiteSettings,
  meanStd,
  mergeSuiteSettings,
  OrderflowSuite,
  percentile,
  roundCrossings,
  SuiteAlert,
  SuiteSettings,
} from '../src/indicators/orderflowSuite';

const grid = new PriceGrid(1);
const TF = 60_000;

/** Hand-built bar. rows: price → [bid, ask]. open/close default to low/high. */
function bar(i: number, rows: Record<number, [number, number]>, o: { open?: number; close?: number } = {}): FootprintBar {
  const levels = new Map<number, { bid: number; ask: number }>();
  let vol = 0;
  let delta = 0;
  for (const [p, [bid, ask]] of Object.entries(rows)) {
    levels.set(grid.row(Number(p)), { bid, ask });
    vol += bid + ask;
    delta += ask - bid;
  }
  const ps = Object.keys(rows).map(Number);
  const low = Math.min(...ps);
  const high = Math.max(...ps);
  return { start: i * TF, open: o.open ?? low, high, low, close: o.close ?? high, volume: vol, delta, maxDelta: Math.max(0, delta), minDelta: Math.min(0, delta), trades: ps.length, levels };
}

/** Simple bar with a given delta at one price range. */
function deltaBar(i: number, delta: number, lo = 100, hi = 102, o: { open?: number; close?: number } = {}): FootprintBar {
  const rows: Record<number, [number, number]> = {};
  const n = hi - lo + 1;
  for (let p = lo; p <= hi; p++) rows[p] = [10, 10 + delta / n];
  return bar(i, rows, o);
}

function suiteWith(patch: (s: SuiteSettings) => void = () => {}): { suite: OrderflowSuite; alerts: SuiteAlert[] } {
  const s = defaultSuiteSettings();
  for (const k of Object.keys(s) as Array<keyof SuiteSettings>) s[k].enabled = true;
  patch(s);
  const suite = new OrderflowSuite(grid, s);
  const alerts: SuiteAlert[] = [];
  suite.onAlert = (a) => alerts.push(a);
  return { suite, alerts };
}

/** Feeds trades through a real FootprintAggregator + suite (the live path). */
function feed(suite: OrderflowSuite, trades: Trade[], fp = new FootprintAggregator(grid, TF)): FootprintAggregator {
  for (const t of trades) {
    fp.add(t);
    suite.onTrade(t, fp.last!);
  }
  return fp;
}
const tr = (ts: number, price: number, size: number, side: Side): Trade => ({ ts, price, size, side });

describe('helpers', () => {
  it('meanStd, percentile, sqrt bubble sizing', () => {
    expect(meanStd([2, 4, 4, 4, 5, 5, 7, 9])).toEqual({ mean: 5, sd: 2, n: 8 });
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 97)).toBe(97);
    expect(percentile(xs, 100)).toBe(100);
    expect(bubbleRadius(16, 16, 0, 10)).toBe(10);
    expect(bubbleRadius(4, 16, 0, 10)).toBe(5); // √(4/16) = 0.5
    expect(bubbleRadius(1, 16, 0, 10)).toBe(2.5);
    expect(bubbleRadius(1, 16, 4, 10)).toBe(5.5);
  });

  it('round numbers: auto step and crossings', () => {
    expect(autoRoundStep(67_000)).toBe(500);
    expect(autoRoundStep(2_500)).toBe(20);
    expect(autoRoundStep(150)).toBe(1);
    expect(autoRoundStep(1.08)).toBe(0.01);
    expect(roundCrossings(19_950, 20_010, 100)).toEqual([20_000]);
    expect(roundCrossings(20_010, 19_990, 100)).toEqual([20_000]);
    expect(roundCrossings(20_000, 20_050, 100)).toEqual([]); // leaving a level is not a cross
    expect(roundCrossings(19_990, 20_210, 100)).toEqual([20_000, 20_100, 20_200]);
  });

  it('mergeSuiteSettings keeps defaults for missing/invalid keys', () => {
    const m = mergeSuiteSettings({ bigPrints: { k: 3, lookback: 'x', bogus: 1 }, pulse: null });
    expect(m.bigPrints.k).toBe(3);
    expect(m.bigPrints.lookback).toBe(100);
    expect((m.bigPrints as unknown as Record<string, unknown>).bogus).toBeUndefined();
    expect(m.pulse.sensitivity).toBe(1);
  });
});

describe('Big Print Absorption', () => {
  const opts = (s: SuiteSettings) => {
    s.bigPrints.source = 'trades';
    s.bigPrints.minSamples = 10;
  };

  /** Bar i with `n` small prints of size 1/2 alternating, plus optional extra prints. */
  function barTrades(i: number, n: number, extra: Trade[] = []): Trade[] {
    const out: Trade[] = [];
    for (let k = 0; k < n; k++) out.push(tr(i * TF + k * 100, 100 + (k % 3), k % 2 ? 2 : 1, k % 2 ? 'buy' : 'sell'));
    return [...out, ...extra.map((e, k) => ({ ...e, ts: i * TF + 5000 + k }))];
  }

  it('threshold = mean + k·σ of the population (incl. the closing bar); marks largest print per side', () => {
    const { suite, alerts } = suiteWith(opts);
    const trades = [
      ...barTrades(0, 20),
      ...barTrades(1, 20),
      ...barTrades(2, 20, [tr(0, 104, 30, 'buy'), tr(0, 103, 20, 'buy'), tr(0, 99, 25, 'sell')]),
      tr(3 * TF, 100, 1, 'buy'), // opens bar 3 → closes bar 2
    ];
    feed(suite, trades);
    const pop = trades.filter((t) => t.ts < 3 * TF).map((t) => t.size);
    const { mean, sd } = meanStd(pop);
    expect(suite.bigPrints.stats.threshold).toBeCloseTo(mean + 2 * sd);
    expect(suite.bigPrints.stats.n).toBe(63);
    const m = suite.bigPrints.markers;
    expect(m).toHaveLength(2);
    const buy = m.find((x) => x.side === 'buy')!;
    expect(buy).toMatchObject({ barStart: 2 * TF, price: 104, volume: 50, maxPrint: 30, count: 2 });
    expect(m.find((x) => x.side === 'sell')).toMatchObject({ price: 99, volume: 25, count: 1 });
    expect(alerts.filter((a) => a.source === 'bigPrints')).toHaveLength(2);
  });

  it('population window rolls over `lookback` bars; σ = 0 never qualifies', () => {
    const { suite } = suiteWith((s) => {
      opts(s);
      s.bigPrints.lookback = 2;
    });
    const trades: Trade[] = [];
    for (let i = 0; i < 5; i++) trades.push(...barTrades(i, 10 + i));
    trades.push(tr(5 * TF, 100, 1, 'buy'));
    feed(suite, trades);
    expect(suite.bigPrints.stats.n).toBe(13 + 14); // only bars 3 and 4

    const flat = suiteWith(opts).suite;
    const same: Trade[] = [];
    for (let i = 0; i < 3; i++) for (let k = 0; k < 20; k++) same.push(tr(i * TF + k, 100, 1, 'buy'));
    same.push(tr(3 * TF, 100, 1, 'buy'));
    feed(flat, same);
    expect(flat.bigPrints.stats.sd).toBe(0);
    expect(flat.bigPrints.markers).toHaveLength(0);
  });

  it('minimum-volume floor and minimum population', () => {
    const { suite } = suiteWith((s) => {
      opts(s);
      s.bigPrints.minVolume = 40;
    });
    feed(suite, [...barTrades(0, 20), ...barTrades(1, 20, [tr(0, 104, 30, 'buy')]), tr(2 * TF, 100, 1, 'buy')]);
    expect(suite.bigPrints.markers).toHaveLength(0);

    const few = suiteWith((s) => {
      opts(s);
      s.bigPrints.minSamples = 1000;
    }).suite;
    feed(few, [...barTrades(0, 20, [tr(0, 104, 30, 'buy')]), tr(TF, 100, 1, 'buy')]);
    expect(few.bigPrints.markers).toHaveLength(0);
  });

  it('parent-print mode merges same-side fills within the window', () => {
    const { suite } = suiteWith((s) => {
      s.bigPrints.minSamples = 10;
      s.bigPrints.parentWindowMs = 30;
    });
    const trades: Trade[] = [];
    for (let k = 0; k < 30; k++) trades.push(tr(k * 1000, 100, 1, k % 2 ? 'buy' : 'sell'));
    // One 40-lot order split into 8 fills of 5 within 10 ms.
    for (let k = 0; k < 8; k++) trades.push(tr(40_000 + k, 101 + (k >> 2), 5, 'buy'));
    trades.push(tr(50_000, 100, 1, 'sell'));
    trades.push(tr(TF, 100, 1, 'sell'));
    feed(suite, trades);
    const m = suite.bigPrints.markers;
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ side: 'buy', volume: 40, count: 1, price: 102 }); // vwap 101.5 → row 102
  });
});

describe('Delta Surge', () => {
  it('fires once when the streak reaches N; minDelta defers it; sign required', () => {
    const run = (deltas: number[], patch: (s: SuiteSettings) => void = () => {}) => {
      const { suite } = suiteWith(patch);
      deltas.forEach((d, i) => suite.closeBar(deltaBar(i, d)));
      return suite.deltaSurge.markers.map((m) => ({ i: m.barStart / TF, dir: m.dir, streak: m.streak }));
    };
    expect(run([-5, 1, 2, 3, 4, 5])).toEqual([{ i: 3, dir: 'bull', streak: 3 }]);
    expect(run([-5, 1, 2, 3, 4, 5], (s) => (s.deltaSurge.minDelta = 4))).toEqual([{ i: 4, dir: 'bull', streak: 4 }]);
    expect(run([5, 1, -2, -3, -4])).toEqual([{ i: 3, dir: 'bear', streak: 3 }]);
    expect(run([-9, -8, -7, -6])).toEqual([]); // rising but still negative
    expect(run([-9, -8, -7, -6], (s) => (s.deltaSurge.requireSign = false))).toEqual([{ i: 3, dir: 'bull', streak: 3 }]);
    expect(run([1, 2, 3, 4, 3, 4, 5, 6])).toEqual([
      { i: 3, dir: 'bull', streak: 3 },
      { i: 7, dir: 'bull', streak: 3 },
    ]);
  });
});

describe('HVN Levels', () => {
  /** Bars whose profile peaks at 100 (rows 90..110). */
  const profileBar = (i: number) => {
    const rows: Record<number, [number, number]> = {};
    for (let p = 90; p <= 110; p++) {
      const v = Math.max(1, 50 - 10 * Math.abs(p - 100));
      rows[p] = [v / 2, v / 2];
    }
    return bar(i, rows, { open: 100, close: 100 });
  };

  it('maps the profile HVN and alerts on touch-then-reject only', () => {
    const { suite, alerts } = suiteWith((s) => {
      s.hvnLevels.mode = 'rolling';
      s.hvnLevels.cooldownBars = 0;
    });
    for (let i = 0; i < 5; i++) suite.closeBar(profileBar(i));
    expect(suite.hvn.levels.map((l) => l.price)).toContain(100);
    // Support reaction: opens above, trades to 100, closes ≥ 2 rows above.
    suite.closeBar(bar(5, { 100: [1, 1], 101: [1, 1], 102: [1, 1], 103: [1, 1] }, { open: 103, close: 103 }));
    // Pass-through (opens above, closes below) is NOT a reaction.
    suite.closeBar(bar(6, { 98: [1, 1], 99: [1, 1], 100: [1, 1], 101: [1, 1] }, { open: 101, close: 98 }));
    // Resistance: opens below, trades up to 100, closes ≥ 2 rows below.
    suite.closeBar(bar(7, { 97: [1, 1], 98: [1, 1], 99: [1, 1], 100: [1, 1] }, { open: 98, close: 97 }));
    // Touch but close only 1 row away → no reaction.
    suite.closeBar(bar(8, { 100: [1, 1], 101: [1, 1], 102: [1, 1] }, { open: 102, close: 101 }));
    expect(suite.hvn.reactions.map((r) => ({ i: r.barStart / TF, dir: r.dir, p: r.price }))).toEqual([
      { i: 5, dir: 'bull', p: 100 },
      { i: 7, dir: 'bear', p: 100 },
    ]);
    expect(alerts.filter((a) => a.source === 'hvnLevels')).toHaveLength(2);
  });

  it('rolling mode drops old bars; cooldown suppresses repeats', () => {
    const { suite } = suiteWith((s) => {
      s.hvnLevels.mode = 'rolling';
      s.hvnLevels.rollingBars = 3;
      s.hvnLevels.cooldownBars = 5;
    });
    for (let i = 0; i < 5; i++) suite.closeBar(profileBar(i));
    expect(suite.hvn.profile.total).toBeCloseTo(3 * profileBar(0).volume);
    const react = (i: number) => bar(i, { 100: [1, 1], 101: [1, 1], 102: [1, 1], 103: [1, 1] }, { open: 103, close: 103 });
    suite.closeBar(react(5));
    suite.closeBar(react(6));
    expect(suite.hvn.reactions).toHaveLength(1);
  });
});

describe('Imbalance Zones', () => {
  const imbBar = (i: number) => bar(i, { 99: [1, 0], 100: [1, 10], 101: [1, 10], 102: [1, 10] }, { open: 99, close: 102 });

  it('creates a buy zone from a 3-row stack at 300 % and removes it when touched', () => {
    const { suite, alerts } = suiteWith();
    suite.closeBar(imbBar(0));
    const z = suite.imbZones.zones;
    expect(z).toHaveLength(1);
    expect(z[0]).toMatchObject({ side: 'buy', fromRow: 100, toRow: 102, bottom: 99.5, top: 102.5, ratio: 10, volume: 30, count: 3 });
    expect(z[0].strength).toBeGreaterThan(0);
    expect(z[0].strength).toBeLessThanOrEqual(1);
    const next = bar(1, { 105: [1, 1] });
    suite.onTrade(tr(TF + 1, 105, 1, 'buy'), next);
    expect(suite.imbZones.zones).toHaveLength(1);
    suite.onTrade(tr(TF + 2, 102, 1, 'sell'), next);
    expect(suite.imbZones.zones).toHaveLength(0);
    expect(alerts.some((a) => a.source === 'imbZones' && /touched buy/.test(a.text))).toBe(true);
  });

  it('keeps touched zones (with touch time) when configured; respects ratio & stack', () => {
    const { suite } = suiteWith((s) => (s.imbZones.keepTouched = true));
    suite.closeBar(imbBar(0));
    suite.closeBar(bar(1, { 101: [1, 1], 104: [1, 1] })); // bar range overlaps → touched
    expect(suite.imbZones.zones[0].touchedTs).toBe(TF);

    expect(suiteWith((s) => (s.imbZones.ratio = 11)).suite.imbZones.zones).toHaveLength(0);
    const tall = suiteWith((s) => (s.imbZones.stack = 4)).suite;
    tall.closeBar(imbBar(0));
    expect(tall.imbZones.zones).toHaveLength(0);
  });
});

describe('Directional POC Pivots', () => {
  it('extreme rule: POC at the high with buy-side POC delta and positive bar delta → bullish', () => {
    const { suite } = suiteWith((s) => (s.dirPoc.usePivots = false));
    suite.closeBar(bar(0, { 100: [2, 1], 101: [2, 2], 102: [2, 2], 103: [2, 3], 104: [2, 20] }));
    suite.closeBar(bar(1, { 100: [20, 2], 101: [3, 2], 102: [2, 2], 103: [2, 2], 104: [1, 2] }));
    // POC at the high but sellers dominate the POC → not directional.
    suite.closeBar(bar(2, { 100: [1, 2], 101: [2, 2], 102: [2, 2], 103: [2, 3], 104: [20, 22] }));
    expect(suite.dirPoc.levels.map((l) => ({ i: l.barStart / TF, dir: l.dir, p: l.price, r: l.reason }))).toEqual([
      { i: 0, dir: 'bull', p: 104, r: 'extreme' },
      { i: 1, dir: 'bear', p: 100, r: 'extreme' },
    ]);
  });

  it('pivot rule: confirmed N bars later, drawn at the pivot bar, revisited by price', () => {
    const { suite, alerts } = suiteWith((s) => {
      s.dirPoc.useExtreme = false;
      s.dirPoc.pivotStrength = 2;
    });
    const pocBar = (i: number, poc: number) => bar(i, { [poc - 1]: [1, 1], [poc]: [5, 5], [poc + 1]: [1, 1] });
    [100, 101, 105, 102, 101].forEach((p, i) => {
      suite.closeBar(pocBar(i, p));
      if (i < 4) expect(suite.dirPoc.levels).toHaveLength(0); // no look-ahead
    });
    expect(suite.dirPoc.levels).toHaveLength(1);
    expect(suite.dirPoc.levels[0]).toMatchObject({ barStart: 2 * TF, createdAt: 4 * TF, price: 105, dir: 'bear', reason: 'pivot' });
    suite.onTrade(tr(5 * TF + 1, 104, 1, 'buy'), pocBar(5, 103));
    expect(suite.dirPoc.levels[0].revisitedTs).toBeUndefined();
    suite.onTrade(tr(5 * TF + 2, 105, 1, 'buy'), pocBar(5, 103));
    expect(suite.dirPoc.levels[0].revisitedTs).toBe(5 * TF + 2);
    expect(alerts.some((a) => /revisited/.test(a.text))).toBe(true);
  });
});

describe('Pressure Toolkit', () => {
  it('bubbles = cells at/above the window percentile', () => {
    const { suite } = suiteWith((s) => {
      s.pressure.percentile = 95;
      s.pressure.bubblesPerBar = 1;
    });
    for (let i = 0; i < 12; i++) suite.closeBar(bar(i, { 100: [1, 1], 101: [1, 1] }));
    expect(suite.pressure.bubbles.length).toBeGreaterThan(0); // all equal → every cell is at the percentile, capped per bar
    expect(suite.pressure.bubbles.every((b) => b.volume === 1)).toBe(true);
    const n = suite.pressure.bubbles.length;
    suite.closeBar(bar(12, { 100: [1, 1], 101: [1, 50] }));
    const added = suite.pressure.bubbles.slice(n);
    expect(added).toEqual([{ barStart: 12 * TF, createdAt: 12 * TF, price: 101, side: 'buy', volume: 50 }]);
  });

  it('absorption dot + line until broken; round-number cross alerts with cooldown', () => {
    const { suite, alerts } = suiteWith((s) => (s.pressure.roundStep = 10));
    const abs = bar(0, { 100: [20, 2], 101: [10, 2], 102: [5, 1], 103: [1, 3], 104: [1, 3], 105: [1, 3], 106: [1, 3] }, { open: 103, close: 105 });
    suite.closeBar(abs);
    const line = suite.pressure.absorptions[0];
    expect(line).toMatchObject({ price: 100, dir: 'bull' });
    const b1 = bar(1, { 100: [1, 1] });
    suite.onTrade(tr(TF + 1, 100, 1, 'sell'), b1);
    expect(line.brokenTs).toBeUndefined();
    suite.onTrade(tr(TF + 2, 99, 1, 'sell'), b1);
    expect(line.brokenTs).toBe(TF + 2);
    expect(alerts.some((a) => /broken/.test(a.text))).toBe(true);

    suite.onTrade(tr(TF + 3, 101, 1, 'buy'), b1); // crosses 100 up
    suite.onTrade(tr(TF + 4, 99, 1, 'sell'), b1); // crosses 100 down (cooldown → no 2nd alert)
    expect(suite.pressure.crosses.map((c) => [c.level, c.dir])).toEqual([
      [100, 'up'],
      [100, 'down'],
    ]);
    expect(alerts.filter((a) => /round level 100/.test(a.text))).toHaveLength(1);
  });

  it('big-trade layer reuses Big Print markers; alerts when only the toolkit is on', () => {
    const { suite, alerts } = suiteWith((s) => {
      s.bigPrints.enabled = false;
      s.bigPrints.source = 'trades';
      s.bigPrints.minSamples = 5;
    });
    const trades: Trade[] = [];
    for (let k = 0; k < 20; k++) trades.push(tr(k, 100, 1 + (k % 2), 'buy'));
    trades.push(tr(30, 100, 30, 'sell'), tr(TF, 100, 1, 'buy'));
    feed(suite, trades);
    expect(suite.bigPrints.markers).toHaveLength(1);
    expect(alerts.filter((a) => a.source === 'bigPrints')).toHaveLength(1);
  });
});

describe('Pulse Arrows', () => {
  const only = (key: 'deltaFlip' | 'stackedImb' | 'absorption' | 'cvdDiv', patch: (s: SuiteSettings) => void = () => {}) =>
    suiteWith((s) => {
      s.pulse.deltaFlip = s.pulse.stackedImb = s.pulse.absorption = s.pulse.cvdDiv = false;
      s.pulse[key] = true;
      patch(s);
    });

  it('D: delta flip with size vs average and agreeing body; sensitivity scales the bar', () => {
    const { suite } = only('deltaFlip');
    for (let i = 0; i < 6; i++) suite.closeBar(deltaBar(i, -10, 100, 102, { open: 102, close: 100 }));
    suite.closeBar(deltaBar(6, 12, 100, 102, { open: 100, close: 102 })); // 12 < 1.5 × 10
    expect(suite.pulse.arrows).toHaveLength(0);
    const hi = only('deltaFlip', (s) => (s.pulse.sensitivity = 2)).suite; // need ≥ 7.5
    for (let i = 0; i < 6; i++) hi.closeBar(deltaBar(i, -10, 100, 102, { open: 102, close: 100 }));
    hi.closeBar(deltaBar(6, 12, 100, 102, { open: 100, close: 102 }));
    expect(hi.pulse.arrows).toMatchObject([{ dir: 'bull', types: ['deltaFlip'], price: 100 }]);
  });

  it('S: stacked imbalance', () => {
    const { suite } = only('stackedImb');
    suite.closeBar(bar(0, { 99: [1, 0], 100: [1, 10], 101: [1, 10], 102: [1, 10] }, { open: 99, close: 102 }));
    expect(suite.pulse.arrows).toMatchObject([{ dir: 'bull', types: ['stackedImb'] }]);
  });

  it('A: absorption at the extreme', () => {
    const { suite } = only('absorption');
    suite.closeBar(bar(0, { 100: [1, 3], 101: [1, 3], 102: [1, 3], 103: [1, 3], 104: [2, 5], 105: [2, 10], 106: [2, 20] }, { open: 103, close: 101 }));
    expect(suite.pulse.arrows).toMatchObject([{ dir: 'bear', types: ['absorption'], price: 106 }]);
  });

  it('C: CVD divergence — new high not confirmed by cumulative delta', () => {
    const { suite } = only('cvdDiv', (s) => (s.pulse.divLookback = 3));
    suite.closeBar(deltaBar(0, 10, 98, 100));
    suite.closeBar(deltaBar(1, 10, 99, 101));
    suite.closeBar(deltaBar(2, 10, 100, 102));
    suite.closeBar(deltaBar(3, -5, 101, 103)); // high 103 > 102, CVD 25 ≤ 30
    expect(suite.pulse.arrows).toMatchObject([{ barStart: 3 * TF, dir: 'bear', types: ['cvdDiv'] }]);
    const ok = only('cvdDiv', (s) => (s.pulse.divLookback = 3)).suite;
    [10, 10, 10, 15].forEach((d, i) => ok.closeBar(deltaBar(i, d, 98 + i, 100 + i)));
    expect(ok.pulse.arrows).toHaveLength(0); // CVD confirmed the high
  });
});

describe('Naked Swing Levels', () => {
  const hl = (i: number, low: number, high: number, close = (low + high) / 2) => bar(i, { [low]: [1, 1], [high]: [1, 1] }, { open: close, close });

  it('confirms N bars later, touched by a trade, breakout then retest', () => {
    const { suite, alerts } = suiteWith((s) => (s.nakedSwings.strength = 2));
    const hs: Array<[number, number]> = [
      [5, 10],
      [6, 11],
      [9, 15],
      [7, 12],
      [6, 11],
    ];
    hs.forEach(([l, h], i) => {
      suite.closeBar(hl(i, l, h));
      if (i < 4) expect(suite.naked.levels.filter((L) => L.kind === 'high')).toHaveLength(0);
    });
    const H = suite.naked.levels.find((L) => L.kind === 'high')!;
    expect(H).toMatchObject({ price: 15, barStart: 2 * TF, createdAt: 4 * TF, state: 'naked' });
    const b5 = hl(5, 12, 16, 16);
    suite.onTrade(tr(5 * TF + 1, 14, 1, 'buy'), b5);
    expect(H.state).toBe('naked');
    suite.onTrade(tr(5 * TF + 2, 15, 1, 'buy'), b5);
    expect(H.state).toBe('touched');
    expect(H.touchedTs).toBe(5 * TF + 2);
    suite.closeBar(b5); // closes 16 > 15 → breakout
    expect(H.state).toBe('broken');
    suite.closeBar(hl(6, 14, 17, 16)); // dips to 14 ≤ 15, closes above → retest, then removed
    expect(H.state).toBe('retested');
    expect(suite.naked.levels.includes(H)).toBe(false);
    expect(alerts.filter((a) => a.source === 'nakedSwings').map((a) => a.text.split(' ')[0])).toEqual(['Breakout', 'Retest']);
  });

  it('swing lows; equal price in the confirmation bars counts as already touched', () => {
    const { suite } = suiteWith((s) => (s.nakedSwings.strength = 1));
    [
      [10, 20],
      [5, 20],
      [5, 21],
    ].forEach(([l, h], i) => suite.closeBar(hl(i, l, h)));
    // isPivotLow requires the right side not lower — 5 == 5 → pivot, but already touched.
    const L = suite.naked.levels.find((x) => x.kind === 'low')!;
    expect(L).toMatchObject({ price: 5, state: 'touched' });
  });
});

describe('no look-ahead & determinism', () => {
  /** Deterministic random walk with occasional large prints. */
  function stream(n: number): Trade[] {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    let p = 1000;
    const out: Trade[] = [];
    for (let i = 0; i < n; i++) {
      p += Math.round((rnd() - 0.5) * 3);
      const big = rnd() < 0.01;
      out.push({ ts: i * 500, price: p, size: big ? 20 + rnd() * 30 : 0.5 + rnd() * 2, side: rnd() < 0.5 ? 'buy' : 'sell' });
    }
    return out;
  }

  const snapshot = (s: OrderflowSuite, upTo: number) => {
    const keep = <T extends { createdAt: number }>(xs: T[]) => xs.filter((x) => x.createdAt <= upTo);
    const mutable = new Set(['touchedTs', 'revisitedTs', 'brokenTs', 'state', 'brokenAt']);
    const strip = <T extends object>(xs: T[]) => xs.map((x) => JSON.stringify(Object.fromEntries(Object.entries(x).filter(([k]) => !mutable.has(k)))));
    return {
      big: strip(keep(s.bigPrints.markers)),
      surge: strip(keep(s.deltaSurge.markers)),
      hvn: strip(keep(s.hvn.reactions)),
      zones: strip(keep(s.imbZones.zones)),
      poc: strip(keep(s.dirPoc.levels)),
      bubbles: strip(keep(s.pressure.bubbles)),
      abs: strip(keep(s.pressure.absorptions)),
      pulse: strip(keep(s.pulse.arrows)),
    };
  };

  it('objects created by bar k are identical whether or not later data exists', () => {
    const patch = (s: SuiteSettings) => {
      s.imbZones.keepTouched = true;
      s.bigPrints.minSamples = 20;
      s.imbZones.ratio = 2;
    };
    const trades = stream(12_000); // 100 one-minute bars
    const full = suiteWith(patch).suite;
    const fp = feed(full, trades);
    expect(fp.bars.length).toBe(100);
    const k = 60;
    const cut = fp.bars[k + 1].start; // first trade of bar k+1 closes bar k
    const part = suiteWith(patch).suite;
    feed(part, trades.filter((t) => t.ts <= cut));
    const a = snapshot(part, fp.bars[k].start);
    const b = snapshot(full, fp.bars[k].start);
    expect(a).toEqual(b);
    const total = Object.values(a).reduce((n, xs) => n + xs.length, 0);
    expect(total).toBeGreaterThan(10); // the stream actually produced signals
    expect(a.big.length).toBeGreaterThan(0);
    // Naked swing levels (may be pruned later, so subset check): anything the full run created by bar k
    // was already created, with the same creation bar, by the prefix run.
    const key = (L: { barStart: number; price: number; kind: string; createdAt: number }) => `${L.barStart}|${L.price}|${L.kind}|${L.createdAt}`;
    const prefixKeys = new Set(part.naked.levels.map(key));
    const fullEarly = full.naked.levels.filter((L) => L.createdAt <= fp.bars[k].start);
    expect(part.naked.levels.length).toBeGreaterThan(0);
    for (const L of fullEarly) expect(prefixKeys.has(key(L))).toBe(true);
  });

  it('rebuild() replays stored history to the same result', () => {
    const { suite } = suiteWith();
    feed(suite, stream(6_000));
    const before = snapshot(suite, Infinity);
    suite.rebuild();
    expect(snapshot(suite, Infinity)).toEqual(before);
    expect(before.big.length).toBeGreaterThan(0);
    suite.settings.bigPrints.k = 50;
    suite.rebuild();
    expect(suite.bigPrints.markers.length).toBeLessThan(before.big.length);
  });
});
