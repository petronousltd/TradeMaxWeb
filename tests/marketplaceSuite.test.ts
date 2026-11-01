import { describe, expect, it } from 'vitest';
import { applyTrade, newBar } from '../src/core/footprint';
import { sessionKey } from '../src/core/session';
import { FootprintBar, PriceGrid } from '../src/core/types';
import {
  auctionMarks,
  classifyIbDay,
  cvdVwap,
  DEFAULT_IB,
  DEFAULT_LEVELS,
  DEFAULT_MVWAP,
  DEFAULT_OCI,
  DEFAULT_OR,
  DEFAULT_SIZING,
  DEFAULT_ZONES,
  deltaReversals,
  equalLevels,
  initialBalance,
  marketStructure,
  multiVwap,
  oci,
  openingRange,
  positionSize,
  reactionZones,
  sessionGaps,
  sessionLevels,
  volumeExtremes,
  volumeLadders,
  weekKey,
  wickPoc,
  windowOf,
  zonedTs,
} from '../src/indicators/marketplaceSuite';

const MIN = 60_000;
const HOUR = 3_600_000;

/** Bar with explicit OHLC; levels [price, bid, ask]. Without levels volume = vol (delta = d). */
function mk(start: number, o: number, h: number, l: number, c: number, lv: Array<[number, number, number]> = [], rowSize = 1, vol = 10, d = 0): FootprintBar {
  const grid = new PriceGrid(rowSize);
  const b = newBar(start, o);
  for (const [p, bid, ask] of lv) {
    if (bid) applyTrade(b, { ts: start, price: p, size: bid, side: 'sell' }, grid);
    if (ask) applyTrade(b, { ts: start, price: p, size: ask, side: 'buy' }, grid);
  }
  Object.assign(b, { open: o, high: h, low: l, close: c });
  if (!lv.length) Object.assign(b, { volume: vol, delta: d });
  return b;
}
const flat = (start: number, p: number, vol = 10, d = 0) => mk(start, p, p + 0.5, p - 0.5, p, [], 1, vol, d);

describe('time helpers (DST)', () => {
  it('maps local windows to UTC on both sides of the US DST switch', () => {
    // 2026-03-06 is EST (UTC−5), 2026-03-09 is EDT (UTC−4).
    expect(windowOf(Date.UTC(2026, 2, 6, 15), 'America/New_York', '09:30', '16:00')).toEqual({ key: '2026-03-06', startTs: Date.UTC(2026, 2, 6, 14, 30), endTs: Date.UTC(2026, 2, 6, 21) });
    expect(windowOf(Date.UTC(2026, 2, 9, 14), 'America/New_York', '09:30', '16:00')!.startTs).toBe(Date.UTC(2026, 2, 9, 13, 30));
    // London still on GMT on 9 March.
    expect(windowOf(Date.UTC(2026, 2, 9, 9), 'Europe/London', '08:00', '16:30')!.startTs).toBe(Date.UTC(2026, 2, 9, 8));
    // Wrapping overnight window: 23:00 EDT on Mar 8 belongs to the occurrence opened on Mar 8.
    const on = windowOf(Date.UTC(2026, 2, 9, 3), 'America/New_York', '18:00', '09:30')!;
    expect(on.key).toBe('2026-03-08');
    expect(on.endTs).toBe(Date.UTC(2026, 2, 9, 13, 30));
    expect(windowOf(Date.UTC(2026, 2, 9, 16), 'America/New_York', '18:00', '09:30')).toBeUndefined();
    expect(zonedTs('2026-07-01', 9 * 60 + 30, 'America/New_York')).toBe(Date.UTC(2026, 6, 1, 13, 30));
    expect(weekKey('2026-03-08')).toBe('2026-03-02');
    expect(weekKey('2026-03-09')).toBe('2026-03-09');
  });
});

describe('opening range', () => {
  const t0 = Date.UTC(2026, 2, 10, 13, 25); // 09:25 EDT
  const bars: FootprintBar[] = [];
  for (let m = 0; m < 60; m++) {
    const ts = t0 + m * MIN;
    if (m < 5) bars.push(flat(ts, 99));
    else if (m < 20) bars.push(mk(ts, 102, m === 7 ? 105 : 103, m === 12 ? 100 : 101, 102)); // OR 09:30–09:44
    else if (m === 25) bars.push(mk(ts, 104, 106.5, 104, 106)); // close above ORH
    else if (m === 30) bars.push(mk(ts, 106, 108, 105.5, 107)); // touches 107.5 (0.5×)
    else bars.push(flat(ts, 103));
  }
  const cfg = { ...DEFAULT_OR, tz: 'America/New_York', start: '09:30', end: '09:45' };

  it('fixes the range after the window and projects extensions', () => {
    const r = openingRange(bars, cfg, 0.25, t0 + 59 * MIN);
    expect(r.status).toBe('fixed');
    const d = r.current!;
    expect([d.high, d.low]).toEqual([105, 100]);
    expect(d.upTargets.map((t) => t.price)).toEqual([107.5, 110, 112.5, 115]);
    expect(d.downTargets.map((t) => t.price)).toEqual([97.5, 95, 92.5, 90]);
    expect(d.breakUpTs).toBe(t0 + 25 * MIN);
    expect(d.breakDownTs).toBeUndefined();
    expect(d.upTargets[0].hitTs).toBe(t0 + 30 * MIN);
    expect(d.upTargets[1].hitTs).toBeUndefined();
    expect(r.stats).toMatchObject({ high: 105, low: 100, rangePts: 5, rangeTicks: 20 });
    expect(r.stats!.rangePct).toBeCloseTo((5 / 102.5) * 100, 9);
  });

  it('reports idle / collecting / none', () => {
    expect(openingRange(bars.slice(0, 3), cfg, 0.25, t0 + 2 * MIN).status).toBe('idle');
    const coll = openingRange(bars.slice(0, 10), cfg, 0.25, t0 + 9 * MIN);
    expect(coll.status).toBe('collecting');
    expect(coll.current!.done).toBe(false);
    // A day where nothing traded in the window.
    const gapDay = [flat(Date.UTC(2026, 2, 11, 13, 0), 100), flat(Date.UTC(2026, 2, 11, 15, 0), 100)];
    expect(openingRange(gapDay, cfg, 0.25, Date.UTC(2026, 2, 11, 15, 0)).status).toBe('none');
  });

  it('never uses future bars: a break is not known before it happens', () => {
    const r = openingRange(bars.slice(0, 22), cfg, 0.25, t0 + 21 * MIN);
    expect(r.current!.breakUpTs).toBeUndefined();
  });
});

describe('session levels', () => {
  // Trade day A = 2026-03-06 (Mar 5 18:00 EST .. Mar 6 17:59), B = 2026-03-09 (Mar 8 18:00 EDT ..).
  const bars: FootprintBar[] = [];
  for (let h = 0; h < 23; h++) {
    const ts = Date.UTC(2026, 2, 5, 23) + h * HOUR;
    bars.push(h === 5 ? mk(ts, 100, 110, 99, 100) : h === 10 ? mk(ts, 100, 101, 90, 100) : mk(ts, 100, 101, 99, h === 22 ? 101 : 100));
  }
  for (let h = 0; h < 23; h++) {
    const ts = Date.UTC(2026, 2, 8, 22) + h * HOUR;
    bars.push(h === 22 ? mk(ts, 102, 102.5, 101, 102) : mk(ts, 102, h === 3 ? 106 : 103, h === 8 ? 95 : 100.5, 102));
  }
  const now = bars[bars.length - 1].start;

  it('derives prior day / week levels with tested flags, across the DST weekend', () => {
    expect(sessionKey(Date.UTC(2026, 2, 8, 22), DEFAULT_LEVELS.day)).toBe('2026-03-09');
    const r = sessionLevels(bars, DEFAULT_LEVELS, now);
    const get = (id: string) => r.levels.find((l) => l.id === id)!;
    expect(get('pdh')).toMatchObject({ price: 110, tested: false, fromTs: Date.UTC(2026, 2, 8, 22) });
    expect(get('pdl')).toMatchObject({ price: 90, tested: false });
    expect(get('pdc')).toMatchObject({ price: 101, tested: true, testedTs: Date.UTC(2026, 2, 8, 22) });
    expect(get('pwh').price).toBe(110);
    expect(get('pwl').price).toBe(90);
    expect(r.levels.find((l) => l.id === 'pmh')).toBeUndefined(); // same month
    expect(get('do')).toMatchObject({ price: 102, tested: true, testedTs: Date.UTC(2026, 2, 8, 23) }); // revisited after its own first bar
    expect(r.adr).toMatchObject({ adr: 20, todayRange: 11, days: 1 });
    expect(r.adr!.pct).toBeCloseTo(55, 9);
  });

  it('builds session boxes in local time and tracks untested highs/lows', () => {
    const r = sessionLevels(bars, DEFAULT_LEVELS, now);
    const ny = r.sessions.filter((s) => s.id === 'ny');
    expect(ny.map((s) => s.startTs)).toEqual([Date.UTC(2026, 2, 6, 14, 30), Date.UTC(2026, 2, 9, 13, 30)]);
    expect(ny[0]).toMatchObject({ key: '2026-03-06', high: 101, low: 99, done: true });
    // The 16:00 EST bar (after the session) retests both edges of Mar 6; Mar 9's session just closed → untested.
    expect(ny[0].highTestedTs).toBe(Date.UTC(2026, 2, 6, 21));
    expect(ny[0].lowTestedTs).toBe(Date.UTC(2026, 2, 6, 21));
    expect(ny[1]).toMatchObject({ high: 103, low: 100.5, done: true });
    expect(ny[1].highTestedTs).toBeUndefined();
    expect(ny[1].lowTestedTs).toBeUndefined();
    const ldn = r.sessions.filter((s) => s.id === 'london');
    expect(ldn[ldn.length - 1].startTs).toBe(Date.UTC(2026, 2, 9, 8));
  });
});

describe('multi-anchor VWAP', () => {
  it('weights by footprint rows, resets per anchor and freezes the final value', () => {
    const d1 = Date.UTC(2026, 6, 14, 14); // 10:00 EDT, trade day 07-14
    const d2 = Date.UTC(2026, 6, 15, 14);
    const bars = [
      mk(d1, 100, 102, 100, 102, [[100, 1, 0], [102, 0, 3]]), // vwap 101.5
      mk(d1 + HOUR, 102, 104, 102, 104, [[104, 0, 4]]), // (100+306+416)/8 = 102.75
      mk(d2, 110, 110, 110, 110, [[110, 2, 0]]),
    ];
    const cfg = { ...DEFAULT_MVWAP, anchors: DEFAULT_MVWAP.anchors.map((a) => ({ ...a, on: a.id === 'day' || a.id === 'london' })) };
    const [day, ldn] = multiVwap(bars, cfg, 1, HOUR);
    expect(day.points.map((p) => p!.v)).toEqual([101.5, 102.75, 110]);
    expect(day.points[0]!.sd).toBeCloseTo(Math.sqrt((1 * 100 ** 2 + 3 * 102 ** 2) / 4 - 101.5 ** 2), 9);
    expect(day.frozen).toEqual([{ label: 'pD VWAP', value: 102.75, fromTs: d2 }]);
    // London 08:00–16:30 BST = 07:00–15:30Z: 14:00Z and 15:00Z inside.
    expect(ldn.points.map((p) => p?.v)).toEqual([101.5, 102.75, 110]);
    expect(ldn.frozen[0]).toMatchObject({ label: 'pLDN VWAP', value: 102.75, fromTs: d1 + 2 * HOUR });
    const ny = multiVwap([mk(Date.UTC(2026, 6, 14, 12), 1, 1, 1, 1, [[1, 1, 1]])], { ...DEFAULT_MVWAP, anchors: [{ id: 'newyork', on: true, color: '', bands: [] }] }, 1, HOUR)[0];
    expect(ny.points).toEqual([undefined]); // 08:00 EDT is outside 09:30–16:00
  });
});

describe('order-flow control / initiative / efficiency / absorption', () => {
  const base = Array.from({ length: 20 }, (_, i) => mk(i * MIN, 100, 101, 99, i % 2 ? 100.5 : 99.5, [], 1, 100, i % 2 ? 20 : -20));
  it('scores efficient initiative vs absorbed aggression', () => {
    const efficient = mk(20 * MIN, 100, 103, 100, 103, [], 1, 120, 60);
    const absorbed = mk(21 * MIN, 103, 103.5, 102.5, 103, [], 1, 300, 150);
    const r = oci([...base, efficient, absorbed], DEFAULT_OCI);
    const e = r[20];
    const a = r[21];
    expect(e.initiative).toBeCloseTo(0.5, 9);
    expect(e.efficiency).toBeCloseTo(0.5, 9); // move 3/avgRange 2 = 1.5 per push 60/avgΔ 20 = 3
    expect(e.flow).toBeGreaterThan(0);
    expect(e.absorption).toBeCloseTo(0.3, 9); // half-efficient → partial absorption
    expect(e.absLevel).toBe(1);
    expect(a.efficiency).toBe(0);
    expect(a.absorption).toBe(1);
    expect(a.absLevel).toBe(3);
    expect(a.absorbedBy).toBe('sell');
    expect(e.control).toBeGreaterThan(r[19].control);
    expect(a.control).toBeLessThan(e.control);
  });
});

describe('reaction zones', () => {
  it('clusters repeated reversals into zones with touch counts (confirmed pivots only)', () => {
    const highs = [110, 110.5, 109.75];
    const bars: FootprintBar[] = [];
    let t = 0;
    for (let k = 0; k < 3; k++) {
      for (const p of [104, 106, 108, highs[k], 108, 106, 104, 102, 100.25 - (k === 1 ? 0.25 : 0), 102]) bars.push(mk(t++ * MIN, p, p, p, p));
    }
    for (const p of [104, 106, 107, 105]) bars.push(mk(t++ * MIN, p, p, p, p));
    const zones = reactionZones(bars, { ...DEFAULT_ZONES, pivot: 3, tolTicks: 2, minTouches: 3 }, 0.25);
    expect(zones).toHaveLength(2);
    expect(zones[0]).toMatchObject({ touches: 3, lows: 3, highs: 0, lo: 99.75, hi: 100.5 });
    expect(zones[1]).toMatchObject({ touches: 3, highs: 3, lo: 109.5, hi: 110.75 });
  });
});

describe('initial balance', () => {
  it('quartiles, extensions, breakout, bias and first-formed side', () => {
    const t0 = Date.UTC(2026, 6, 15, 13, 30); // 09:30 EDT
    const bars: FootprintBar[] = [];
    for (let m = 0; m < 60; m += 5) bars.push(mk(t0 + m * MIN, 105, m === 10 ? 110 : 106, m === 40 ? 100 : 104, 105, [[105, 5, 5]]));
    bars.push(mk(t0 + 60 * MIN, 109, 112.5, 108, 112, [[112, 0, 10]])); // close-break up
    bars.push(mk(t0 + 65 * MIN, 112, 116, 111, 115.5, [[115, 0, 10]])); // hits ×1.5 (115)
    const r = initialBalance(bars, DEFAULT_IB, 0.25, 1, t0 + 65 * MIN);
    expect(r.status).toBe('fixed');
    const d = r.current!;
    expect([d.high, d.low, d.mid, d.q25, d.q75]).toEqual([110, 100, 105, 102.5, 107.5]);
    expect(d.upExt.map((x) => x.price)).toEqual([115, 120, 130]);
    expect(d.downExt.map((x) => x.price)).toEqual([95, 90, 80]);
    expect(d.firstFormed).toBe('high');
    expect(d.breakState).toBe('up');
    expect(d.bias).toBe('Long');
    expect(d.upExt[0].hitTs).toBe(t0 + 65 * MIN);
    expect(d.extUp).toBeCloseTo(0.6, 9);
    expect(d.dayType).toBe('Normal variation');
    const forming = initialBalance(bars.slice(0, 4), DEFAULT_IB, 0.25, 1, t0 + 15 * MIN);
    expect(forming.status).toBe('collecting');
    expect(forming.current!.dayType).toBe('Forming');
  });

  it('classifies day types', () => {
    const base = { ibHigh: 110, ibLow: 100, rowSize: 1 };
    expect(classifyIbDay({ ...base, dayHigh: 110.5, dayLow: 100, close: 105 })).toBe('Normal');
    expect(classifyIbDay({ ...base, dayHigh: 114, dayLow: 100, close: 112 })).toBe('Normal variation');
    expect(classifyIbDay({ ...base, dayHigh: 113, dayLow: 97, close: 105 })).toBe('Neutral');
    expect(classifyIbDay({ ...base, dayHigh: 125, dayLow: 100, close: 124 })).toBe('Trend');
    expect(classifyIbDay({ ...base, dayHigh: 125, dayLow: 100, close: 112 })).toBe('Normal variation');
    // Two volume peaks (inside IB around 105, beyond the high around 121) split by a thin zone.
    const profile = new Map<number, number>();
    for (let r = 100; r <= 125; r++) profile.set(r, r >= 103 && r <= 107 ? 100 : r >= 119 && r <= 123 ? 80 : 5);
    expect(classifyIbDay({ ...base, dayHigh: 125, dayLow: 100, close: 121, profile })).toBe('Double distribution');
  });
});

describe('position sizing', () => {
  it('tick-exact contracts, SL/TP and R:R for both sides', () => {
    const r = positionSize({ ...DEFAULT_SIZING, account: 10_000, riskPct: 1, tickSize: 0.25, tickValue: 12.5, slTicks: 7, rr: 2 }, { price: 5000.13, rowSize: 1, barHigh: 5001, barLow: 4998.1 });
    expect(r.budget).toBe(100);
    expect(r.long).toMatchObject({ entry: 5000.25, sl: 5000.25 - 1.75, tp: 5003.75, slTicks: 7, tpTicks: 14, qty: 1, risk: 87.5, reward: 175, rr: 2 });
    expect(r.short).toMatchObject({ sl: 5002, tp: 4996.75, qty: 1 });
    const bar = positionSize({ ...DEFAULT_SIZING, tickSize: 0.25, tickValue: 12.5, slMode: 'bar', slOffsetTicks: 1 }, { price: 5000.25, rowSize: 1, barHigh: 5001, barLow: 4998.1 });
    expect(bar.long.slTicks).toBe(10); // (5000.25 − 4997.85)/0.25 = 9.6 → 10
    expect(bar.short.slTicks).toBe(4); // (5001.25 − 5000.25)/0.25
    expect(bar.short.qty).toBe(2); // floor(100 / 50)
  });

  it('fractional lots for linear crypto contracts', () => {
    const r = positionSize({ ...DEFAULT_SIZING, account: 1000, riskPct: 1, tickSize: 0, tickValue: 0, lotStep: 0.001, slTicks: 100 }, { price: 60000.3, rowSize: 0.5, barHigh: 0, barLow: 0 });
    expect(r.tick).toBe(0.5);
    expect(r.long.entry).toBe(60000.5);
    expect(r.long.qty).toBe(0.2);
    expect(r.long.risk).toBeCloseTo(10, 9);
  });
});

describe('extras', () => {
  it('wick POC marks bullish / bearish rejection', () => {
    const bull = mk(0, 104, 105, 100, 105, [[101, 20, 20], [104, 1, 1], [105, 1, 1]]);
    const bear = mk(MIN, 101, 105, 100, 100, [[104, 20, 20], [101, 1, 1]]);
    const body = mk(2 * MIN, 101, 105, 100, 104, [[102, 20, 20]]);
    expect(wickPoc([bull, bear, body], 1).map((m) => [m.label, m.price])).toEqual([
      ['BP', 101],
      ['SP', 104],
    ]);
  });

  it('volume ladders into the extreme, tracked until tested', () => {
    const b = mk(0, 100, 104, 100, 104, [[100, 9, 1], [101, 6, 2], [102, 3, 3], [103, 1, 5], [104, 0, 7]]);
    const after = mk(MIN, 99, 99.5, 98, 99);
    const back = mk(2 * MIN, 99, 103, 99, 102);
    const z = volumeLadders([b, after, back], 1, 4);
    expect(z.map((x) => [x.side, x.lo, x.hi, x.rows])).toEqual([
      ['buy', 100, 104, 5],
      ['sell', 100, 103, 4],
    ]);
    expect(z[0].testedTs).toBe(2 * MIN);
    expect(z[1].testedTs).toBe(MIN);
  });

  it('unfinished auctions and exhaustion prints at confirmed swings', () => {
    const p = (t: number, h: number, l: number, lv: Array<[number, number, number]> = []) => mk(t * MIN, l, h, l, l, lv);
    const bars = [p(0, 101, 100), p(1, 102, 101), p(2, 105, 103, [[105, 2, 3], [104, 10, 10], [103, 10, 10]]), p(3, 102, 101), p(4, 101, 100), p(5, 106, 104)];
    const m = auctionMarks(bars, 1, { pivot: 2, exhaustRatio: 0.2 });
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ side: 'high', price: 105, unfinished: true, exhaustion: false, revisitedTs: 5 * MIN });
    const thin = auctionMarks([p(0, 101, 100), p(1, 102, 101), p(2, 105, 103, [[105, 0, 1], [104, 30, 30], [103, 30, 30]]), p(3, 102, 101), p(4, 101, 100)], 1, { pivot: 2, exhaustRatio: 0.2 });
    expect(thin[0]).toMatchObject({ unfinished: false, exhaustion: true });
  });

  it('session gaps with fill tracking', () => {
    const d1 = Date.UTC(2026, 6, 14, 19, 59); // 15:59 EDT last RTH bar
    const d2 = Date.UTC(2026, 6, 15, 13, 30);
    const bars = [flat(d1, 100), mk(d2, 103, 104, 102, 103.5), mk(d2 + MIN, 103, 103, 101, 101), mk(d2 + 2 * MIN, 101, 101, 99.5, 100)];
    const g = sessionGaps(bars, { tz: 'America/New_York', start: '09:30', end: '16:00', minTicks: 4 }, 0.25);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ prevClose: 100, open: 103, sizeTicks: 12, up: true, filledTs: d2 + 2 * MIN, fill: 1 });
    const partial = sessionGaps(bars.slice(0, 3), { tz: 'America/New_York', start: '09:30', end: '16:00', minTicks: 4 }, 0.25);
    expect(partial[0].fill).toBeCloseTo(2 / 3, 9);
    expect(partial[0].filledTs).toBeUndefined();
  });

  it('equal highs and their sweep', () => {
    const seq = [100, 102, 105, 102, 100, 101, 103, 105.25, 103, 101, 100, 99, 100, 101, 106];
    const bars = seq.map((h, i) => mk(i * MIN, h - 1, h, h - 1, h - 0.5));
    const eq = equalLevels(bars, 0.25, { pivot: 2, tolTicks: 2, maxAgeBars: 100 }).filter((e) => e.side === 'high');
    expect(eq).toHaveLength(1);
    expect(eq[0]).toMatchObject({ price: 105.25, members: [2, 7], sweptTs: 14 * MIN });
  });

  it('market structure labels and BOS / CHoCH on close', () => {
    // up-swing (HL, HH), then a close below the last swing low → CHoCH down.
    const seq: Array<[number, number, number]> = [
      [100, 98, 99], [101, 99, 100], [103, 100, 102], [102, 100, 101], [101, 97, 98], [102, 98, 101], [103, 99, 102],
      [106, 102, 105], [105, 103, 104], [104, 101, 102], [103, 100, 101], [104, 101, 103], [105, 102, 104], [107, 104, 106.5],
      [106, 103, 104], [104, 99, 99.5], [101, 96, 96.5],
    ];
    const bars = seq.map(([h, l, c], i) => mk(i * MIN, (h + l) / 2, h, l, c));
    const ms = marketStructure(bars, 2);
    expect(ms.labels.map((x) => x.label)).toEqual(['HH', 'HL', 'HH']);
    expect(ms.breaks.map((b) => [b.kind, b.dir, b.level])).toEqual([
      ['BOS', 'up', 103],
      ['BOS', 'up', 106],
      ['CHoCH', 'down', 100],
    ]);
    expect(ms.trend).toBe('down');
  });

  it('volume extremes vs prior bars only', () => {
    const bars = Array.from({ length: 30 }, (_, i) => flat(i * MIN, 100, i % 2 ? 90 : 110, 5));
    bars.push(mk(30 * MIN, 100, 104, 99, 103, [], 1, 400, 100));
    const v = volumeExtremes(bars, { lookback: 50, z: 2.5, climaxRange: 1.5 });
    expect(v).toHaveLength(1);
    expect(v[0]).toMatchObject({ i: 30, buy: true, climax: true });
    expect(v[0].z).toBeCloseTo((400 - 100) / 10, 9);
  });

  it('CVD VWAP: volume-weighted mean of session CVD, σ and z-score, reset per session', () => {
    const bars = [flat(0, 100, 1, 10), flat(MIN, 100, 3, -2), flat(2 * MIN, 100, 1, 5)];
    const r = cvdVwap(bars, (i) => i === 2);
    // cvd: 10, 8 ; weights 1, 3 → mean 8.5, var = (100 + 3·64)/4 − 72.25 = 0.75
    expect(r[1]).toMatchObject({ cvd: 8, mean: 8.5 });
    expect(r[1].sd).toBeCloseTo(Math.sqrt(0.75), 9);
    expect(r[1].z).toBeCloseTo(-0.5 / Math.sqrt(0.75), 9);
    expect(r[2]).toMatchObject({ cvd: 5, mean: 5, sd: 0, z: 0 });
  });

  it('delta reversal needs an outlier delta, a flip and price confirmation', () => {
    const bars = Array.from({ length: 12 }, (_, i) => flat(i * MIN, 100, 10, i % 2 ? 2 : -2));
    bars.push(mk(12 * MIN, 100, 100, 97, 97.5, [], 1, 50, -40)); // selling climax
    bars.push(mk(13 * MIN, 97.5, 99, 97.5, 98.5, [], 1, 30, 12)); // flip + higher close
    const r = deltaReversals(bars, { lookback: 30, k: 2 });
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ i: 13, bull: true, label: 'Δ↑' });
    bars[13] = mk(13 * MIN, 97.5, 98, 97, 97.2, [], 1, 30, 12); // no price confirmation
    expect(deltaReversals(bars, { lookback: 30, k: 2 })).toHaveLength(0);
  });
});
