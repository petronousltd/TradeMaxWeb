import { describe, expect, it } from 'vitest';
import { applyTrade, newBar } from '../src/core/footprint';
import { FootprintBar, PriceGrid } from '../src/core/types';
import { classifyIb, DEFAULT_IB, initialBalance, percentile } from '../src/indicators/marketplaceSuite';
import {
  buildProfile,
  computeSessionProfile,
  detectSwings,
  DEFAULT_SWING,
  DEFAULT_VWAP_PLUS,
  htfCandles,
  lineValue,
  pocIndex,
  profileShape,
  SessionProfileEngine,
  SessionSpec,
  SwingProfileEngine,
  valueAreaOf,
  vwapPlus,
} from '../src/indicators/profilePack';
import { darvasBoxes, DEFAULT_FIB, failedAuctions, fibPrice, timeRangeFib, untestedSessionLevels } from '../src/indicators/profilePackStructure';

const MIN = 60_000;
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 2, 2, 0, 0); // Monday 2026-03-02 00:00 UTC

/** Bar with explicit OHLC; levels [price, bid, ask]. Without levels the bar has `vol` volume and no rows. */
function mk(start: number, o: number, h: number, l: number, c: number, lv: Array<[number, number, number]> = [], vol = 10, approx = false): FootprintBar {
  const grid = new PriceGrid(1);
  const b = newBar(start, o);
  for (const [p, bid, ask] of lv) {
    if (bid) applyTrade(b, { ts: start, price: p, size: bid, side: 'sell' }, grid);
    if (ask) applyTrade(b, { ts: start, price: p, size: ask, side: 'buy' }, grid);
  }
  Object.assign(b, { open: o, high: h, low: l, close: c });
  if (!lv.length) Object.assign(b, { volume: vol, delta: 0 });
  if (approx) b.approx = true;
  return b;
}
/** Bar trading `vol` at each integer price in [l, h]. */
const range = (start: number, o: number, h: number, l: number, c: number, vol = 1) => {
  const lv: Array<[number, number, number]> = [];
  for (let p = l; p <= h; p++) lv.push([p, vol / 2, vol / 2]);
  return mk(start, o, h, l, c, lv);
};
const daily: SessionSpec = { preset: 'daily', tz: 'UTC', start: '00:00', end: '00:00', day: { tz: 'UTC', sessionStart: '00:00' } };
const svpCfg = { vaPct: 0.7, rowGroup: 1, maxRows: 500, tpoMinutes: 0, deltaK: 2.5 };

describe('profile POC / value area', () => {
  it('finds the POC and grows the value area toward the heavier side', () => {
    const p = buildProfile([mk(T0, 100, 104, 100, 102, [[100, 5, 5], [101, 10, 10], [102, 25, 25], [103, 7.5, 7.5], [104, 2.5, 2.5]])], 1, 1);
    expect(p.total).toBe(100);
    const va = valueAreaOf(p, 'vol', 0.7)!;
    expect(va.poc).toBe(102);
    // 50 at the POC; next rows 103 (15) vs 101 (20) → 101 is added, 70 % reached.
    expect([va.val, va.vah]).toEqual([101, 102]);
    expect(va.enclosed).toBeCloseTo(0.7);
  });

  it('breaks POC ties toward the middle, then the lower row', () => {
    expect(pocIndex([10, 30, 30, 10])).toBe(1);
    expect(pocIndex([30, 1, 1, 1, 30])).toBe(0);
    expect(pocIndex([5, 9, 1, 9, 5])).toBe(1);
  });

  it('groups rows and spreads volume of bars without levels evenly', () => {
    const p = buildProfile([mk(T0, 100, 103, 100, 101, [], 8)], 1, 2);
    // Rows 100..103 → groups 50 (100,101) and 51 (102,103), 4 volume each.
    expect(p.vol).toEqual([4, 4]);
    expect(p.lo).toBe(50);
    expect(buildProfile([mk(T0, 1, 1, 1, 1, [[1, 1, 1]], 0, true)], 1, 1).approx).toBe(true);
  });

  it('counts TPOs once per period and recognises shapes', () => {
    const bars = [range(T0, 100, 104, 100, 102), range(T0 + 5 * MIN, 102, 102, 101, 101), range(T0 + 30 * MIN, 101, 103, 103, 103)];
    const p = buildProfile(bars, 1, 1, 30 * MIN);
    // Period 1 (first two bars) touches 100..104 once each; period 2 touches 103.
    expect(p.tpo).toEqual([1, 1, 1, 2, 1]);
    // b-shape: heavy at the bottom.
    const b = buildProfile([mk(T0, 100, 109, 100, 101, [[100, 20, 20], [101, 30, 30], [102, 20, 20], [103, 3, 3], [104, 2, 2], [105, 1, 1], [106, 1, 1], [107, 1, 1], [108, 1, 1], [109, 1, 1]])], 1, 1);
    expect(profileShape(b, valueAreaOf(b, 'vol', 0.7)!)).toBe('b');
    // Two separated peaks → B.
    const dd = buildProfile([mk(T0, 100, 108, 100, 101, [[100, 10, 10], [101, 20, 20], [102, 10, 10], [103, 1, 1], [104, 0.5, 0.5], [105, 1, 1], [106, 10, 10], [107, 20, 20], [108, 10, 10]])], 1, 1);
    expect(profileShape(dd, valueAreaOf(dd, 'vol', 0.7)!)).toBe('B');
  });
});

describe('developing POC', () => {
  it('tracks the POC after every bar and ends at the final POC', () => {
    const bars = [mk(T0, 100, 100, 100, 100, [[100, 5, 5]]), mk(T0 + 5 * MIN, 105, 105, 105, 105, [[105, 15, 15]]), mk(T0 + 10 * MIN, 100, 100, 100, 100, [[100, 15, 15]])];
    const sp = computeSessionProfile(bars, svpCfg, 1);
    expect(sp.devVpoc.map((d) => d.price)).toEqual([100, 105, 100]);
    expect(sp.devVpoc.map((d) => d.ts)).toEqual(bars.map((b) => b.start));
    expect(sp.vol!.poc).toBe(sp.devVpoc[sp.devVpoc.length - 1].price);
  });
});

describe('naked POC', () => {
  it('stays naked until a later bar trades through it, scanned incrementally', () => {
    const day1 = [mk(T0, 100, 101, 99, 100, [[99, 1, 1], [100, 10, 10], [101, 1, 1]]), mk(T0 + HOUR, 100, 101, 100, 101, [[100, 5, 5], [101, 1, 1]])];
    const day2 = [mk(T0 + 24 * HOUR, 110, 112, 108, 111, [[110, 3, 3]]), mk(T0 + 25 * HOUR, 111, 115, 105, 112, [[112, 3, 3]])];
    const eng = new SessionProfileEngine();
    const cfg = { ...svpCfg, session: daily };
    let s = eng.update([...day1, ...day2], cfg, 1, T0 + 25 * HOUR);
    expect(s).toHaveLength(2);
    expect(s[0].closed).toBe(true);
    expect(s[0].vol!.poc).toBe(100);
    expect(s[0].pocTouchTs).toBeUndefined();
    expect(s[1].closed).toBe(false);
    const touch = mk(T0 + 26 * HOUR, 106, 107, 99.5, 101, [[100, 2, 2]]);
    s = eng.update([...day1, ...day2, touch], cfg, 1, touch.start);
    expect(s[0].pocTouchTs).toBe(touch.start);
    // Cached closed session object is reused.
    expect(eng.update([...day1, ...day2, touch], cfg, 1, touch.start)[0]).toBe(s[0]);
  });

  it('rescans the forming bar: a touch later in the same bar is found', () => {
    const day1 = [mk(T0, 100, 101, 99, 100, [[99, 1, 1], [100, 10, 10], [101, 1, 1]]), mk(T0 + HOUR, 100, 101, 100, 101, [[100, 5, 5], [101, 1, 1]])];
    const day2 = [mk(T0 + 24 * HOUR, 110, 112, 108, 111, [[110, 3, 3]])];
    const eng = new SessionProfileEngine();
    const cfg = { ...svpCfg, session: daily };
    const t = T0 + 25 * HOUR;
    // The forming bar first trades 106–107 (no touch), then extends down through the POC (100).
    expect(eng.update([...day1, ...day2, mk(t, 106, 107, 106, 107, [[106, 1, 1]])], cfg, 1, t)[0].pocTouchTs).toBeUndefined();
    expect(eng.update([...day1, ...day2, mk(t, 106, 107, 99.5, 101, [[100, 2, 2]])], cfg, 1, t + MIN)[0].pocTouchTs).toBe(t);
  });
});

describe('swing profiles', () => {
  // 100 → 120 (bars 0..10), → 105 (..15), → 130 (..25), → 118 (..29)
  const path = [100, 102, 104, 106, 108, 110, 112, 114, 116, 118, 120, 117, 114, 111, 108, 105, 108, 111, 114, 117, 120, 122, 124, 126, 128, 130, 127, 124, 121, 118, 119];
  const bars = path.map((p, i) => range(T0 + i * 5 * MIN, p, p + 1, p - 1, p));

  it('detects alternating zigzag pivots (percent mode) without using the forming bar', () => {
    const piv = detectSwings(bars.slice(0, -1), { ...DEFAULT_SWING, mode: 'percent', pct: 5 });
    expect(piv.map((p) => [p.kind, p.price])).toEqual([
      ['low', 99],
      ['high', 121],
      ['low', 104],
      ['high', 131],
    ]);
    for (const p of piv) expect(p.confirmIdx).toBeGreaterThan(p.i);
  });

  it('builds a profile + anchored VWAP per leg and classifies the break of structure', () => {
    const eng = new SwingProfileEngine();
    const r = eng.update(bars, { ...DEFAULT_SWING, mode: 'percent', pct: 5, rowGroup: 1, vwapExtend: 0 }, 1);
    const closed = r.legs.filter((l) => !l.forming);
    expect(closed.map((l) => l.dir)).toEqual(['up', 'down', 'up']);
    const up2 = closed[2];
    expect([up2.fromIdx, up2.toIdx]).toEqual([15, 25]);
    expect(up2.vwap[0].ts).toBe(bars[15].start);
    expect(up2.vwap[up2.vwap.length - 1].ts).toBe(bars[25].start);
    expect(up2.va!.poc).toBeGreaterThan(103);
    // The second up-leg broke the 121 swing high; volume beyond it is as dense as the rest → accepted.
    expect(up2.bos?.level).toBe(121);
    expect(up2.bos?.accepted).toBe(true);
    const forming = r.legs[r.legs.length - 1];
    expect(forming.forming).toBe(true);
    expect(forming.dir).toBe('down');
    expect(forming.toIdx).toBe(bars.length - 1);
    // Closed legs come from the cache on the next update.
    expect(eng.update(bars, { ...DEFAULT_SWING, mode: 'percent', pct: 5, rowGroup: 1, vwapExtend: 0 }, 1).legs[0]).toBe(r.legs[0]);
  });

  it('supports fractal swings', () => {
    const piv = detectSwings(bars, { ...DEFAULT_SWING, mode: 'fractal', fractal: 2 });
    expect(piv.filter((p) => p.kind === 'high').map((p) => p.price)).toEqual([121, 131]);
    expect(piv.find((p) => p.kind === 'low')!.price).toBe(104);
  });
});

describe('VWAP bands and touches', () => {
  it('computes σ bands, first touches and crosses', () => {
    const bars = [
      mk(T0, 100, 110, 100, 105, [[100, 5, 5], [110, 5, 5]]), // vwap 105, sd 5 → touches −1σ, VWAP, +1σ
      mk(T0 + 5 * MIN, 105, 105.5, 104.5, 105, [[105, 0.5, 0.5]]), // touches VWAP again (not a first touch)
      mk(T0 + 10 * MIN, 105, 112, 108, 111, [[111, 0.5, 0.5]]), // closes above +1σ, touches it
    ];
    const r = vwapPlus(bars, { ...DEFAULT_VWAP_PLUS, session: daily, bands: [1, 2] }, 1);
    const p0 = r.points[0]!;
    expect(p0.v).toBe(105);
    expect(p0.sd).toBeCloseTo(5);
    expect(lineValue(p0, 1)).toBeCloseTo(110);
    expect(r.touches.filter((t) => t.i === 0).map((t) => t.line).sort()).toEqual([-1, 0, 1]);
    expect(r.touches.some((t) => t.i === 1)).toBe(false);
    const p2 = r.points[2]!;
    expect(bars[2].low <= lineValue(p2, 1) && bars[2].high >= lineValue(p2, 1)).toBe(true);
    expect(r.touches.some((t) => t.i === 2 && t.line === 1)).toBe(true); // bar 1 did not touch +1σ → first touch
    expect(r.crosses.some((c) => c.i === 2 && c.line === 1 && c.dir === 'up')).toBe(true);
    // markUntil skips the forming bar.
    expect(vwapPlus(bars, { ...DEFAULT_VWAP_PLUS, session: daily, bands: [1] }, 1, 2).crosses.some((c) => c.i === 2)).toBe(false);
  });

  it('labels a rising VWAP with price above it as bull and resets per session', () => {
    const bars = Array.from({ length: 30 }, (_, i) => mk(T0 + i * HOUR * 0.5, 100 + i, 101 + i, 99 + i, 100.8 + i, [[100 + i, 1, 1]]));
    const r = vwapPlus(bars, { ...DEFAULT_VWAP_PLUS, session: daily, slopeLen: 5, slopeThr: 0.05 }, 1);
    expect(r.points[20]!.state).toBe('bull');
    expect(r.points[20]!.angle).toBeGreaterThan(0);
    // 30 half-hour bars from 00:00 UTC all belong to one UTC day → one session start.
    expect(r.points.filter((p) => p?.start).length).toBe(1);
    const two = vwapPlus([...bars.slice(0, 2), mk(T0 + 24 * HOUR, 50, 51, 49, 50, [[50, 1, 1]])], { ...DEFAULT_VWAP_PLUS, session: daily }, 1);
    expect(two.points[2]!.start).toBe(true);
    expect(two.points[2]!.v).toBe(50);
  });
});

describe('HTF candles', () => {
  const bars = Array.from({ length: 24 }, (_, i) => range(T0 + i * 5 * MIN, 100 + i, 101 + i + (i === 15 ? 10 : 0), 99 + i, 100.5 + i));
  const cfg = { tf: '1h' as const, count: 10, maxRows: 100, day: { tz: 'UTC', sessionStart: '00:00' } };

  it('aggregates bars into hourly candles with a per-candle POC', () => {
    const c = htfCandles(bars, cfg, 1, bars[23].start + 5 * MIN);
    expect(c).toHaveLength(2);
    expect([c[0].open, c[0].close, c[0].high, c[0].low]).toEqual([100, 111.5, 112, 99]);
    expect(c[0].forming).toBe(false);
    expect(c[1].high).toBe(126);
    expect(c[0].poc).toBeDefined();
  });

  it('has no look-ahead: the forming candle uses only the bars that exist', () => {
    const k = 16; // bars 0..15 → second hour has bars 12..15
    const part = htfCandles(bars.slice(0, k), cfg, 1, bars[k - 1].start);
    const full = htfCandles(bars, cfg, 1, bars[23].start + 5 * MIN);
    expect(part[1].forming).toBe(true);
    expect(part[1].bars).toBe(4);
    expect(part[1].high).toBe(126); // bar 15 spike
    expect(part[1].close).toBe(115.5);
    expect(part[0]).toEqual(full[0]);
    expect(full[1].close).toBe(123.5);
  });
});

describe('Darvas box', () => {
  //            0     1     2     3     4     5     6     7     8
  const hl: Array<[number, number, number]> = [
    [10, 9, 9.5],
    [11, 10, 10.5],
    [12, 11, 11.5], // top candidate 12
    [11.5, 11, 11.2],
    [11, 10.5, 10.6], // bottom candidate 10.5
    [11.2, 10.8, 11], // 3rd bar without a new high → top confirmed
    [11.4, 10.7, 11.1],
    [11.3, 10.9, 11.2], // 3rd bar without a new low → bottom confirmed
    [12.6, 11.5, 12.5], // close above 12 → breakout up
  ];
  const bars = hl.map(([h, l, c], i) => mk(T0 + i * 5 * MIN, (h + l) / 2, h, l, c));

  it('confirms top and bottom after N bars and marks the breakout', () => {
    const r = darvasBoxes(bars, { confirm: 3, breakMode: 'close', maxBoxes: 10 });
    const b = r.boxes[0];
    expect([b.top, b.topIdx, b.topConfirmIdx]).toEqual([12, 2, 5]);
    expect([b.bottom, b.bottomIdx, b.bottomConfirmIdx]).toEqual([10.5, 4, 7]);
    expect([b.state, b.breakDir, b.breakIdx, b.breakPrice]).toEqual(['broken', 'up', 8, 12]);
    expect(r.trend).toBe('long');
  });

  it('keeps the active box open (current) and abandons a box whose top is exceeded before the bottom confirms', () => {
    const r = darvasBoxes(bars.slice(0, 8), { confirm: 3, breakMode: 'close', maxBoxes: 10 });
    expect(r.current?.state).toBe('active');
    const early = [...bars.slice(0, 6), mk(T0 + 6 * 5 * MIN, 12, 12.4, 11.8, 12.1)];
    const e = darvasBoxes(early, { confirm: 3, breakMode: 'close', maxBoxes: 10 });
    expect(e.boxes).toHaveLength(0);
  });
});

describe('initial balance classifier', () => {
  it('uses tercile thresholds and per-class history', () => {
    const ref = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((r) => ({ range: r, broke: r >= 5, ext: r >= 8 ? 1.2 : 0.3 }));
    const sorted = ref.map((r) => r.range);
    expect(percentile(sorted, 1 / 3)).toBeCloseTo(3.6667, 3);
    const c = classifyIb(ref, { range: 2, done: true })!;
    expect(c.cls).toBe('SMALL');
    expect(classifyIb(ref, { range: 5, done: true })!.cls).toBe('MEDIUM');
    expect(classifyIb(ref, { range: 8, done: false })!.cls).toBe('BIG');
    expect(classifyIb(ref, { range: 8, done: false })!.provisional).toBe(true);
    expect(c.byClass.SMALL).toMatchObject({ n: 3, avgRange: 2, breakoutRate: 0 });
    expect(c.byClass.MEDIUM.breakoutRate).toBeCloseTo(2 / 3);
    expect(c.byClass.BIG).toMatchObject({ n: 3, breakoutRate: 1 });
    expect(c.byClass.BIG.extensionRate).toBeCloseTo(2 / 3);
    expect(classifyIb(ref.slice(0, 2), undefined)).toBeUndefined();
  });

  it('classifies today against completed prior IB sessions (initialBalance integration)', () => {
    // 2026-03-02..05 (EST): IB 09:30–10:30 NY = 14:30–15:30 UTC. IB ranges 2, 4, 6 then today 7.
    const bars: FootprintBar[] = [];
    [2, 4, 6, 7].forEach((r, d) => {
      const base = Date.UTC(2026, 2, 2 + d, 14, 30);
      bars.push(mk(base, 100, 100 + r / 2, 100 - r / 2, 100), mk(base + 30 * MIN, 100, 100.5, 99.5, 100));
      // after the IB: day 2 breaks out by 1 × IB
      bars.push(mk(base + 60 * MIN, 100, d === 1 ? 100 + r / 2 + r : 100, 100, d === 1 ? 104 : 100));
    });
    const now = bars[bars.length - 1].start;
    const res = initialBalance(bars, { ...DEFAULT_IB, classLookback: 60 }, 1, 1, now);
    const c = res.classifier!;
    expect(c.n).toBe(3);
    expect(c.cls).toBe('BIG');
    expect(c.todayRange).toBe(7);
    expect(c.byClass.MEDIUM).toMatchObject({ n: 1, breakoutRate: 1, extensionRate: 1 });
    expect(res.days).toHaveLength(DEFAULT_IB.days);
  });
});

describe('time-range Fibonacci', () => {
  it('fibPrice measures from the swing end', () => {
    expect(fibPrice(110, 100, true, 0.5)).toBe(105);
    expect(fibPrice(110, 100, true, 0)).toBe(110);
    expect(fibPrice(110, 100, false, 0)).toBe(100);
    expect(fibPrice(110, 100, true, -0.272)).toBeCloseTo(112.72);
  });

  it('resets daily and follows the New York window across the March DST switch', () => {
    // 30-min bars 2026-03-06 00:00 UTC → 2026-03-10 00:00 UTC; price = UTC hour of day (+ day offset).
    const bars: FootprintBar[] = [];
    for (let t = Date.UTC(2026, 2, 6); t < Date.UTC(2026, 2, 10); t += 30 * MIN) {
      const d = new Date(t);
      const p = 1000 + d.getUTCDate() * 100 + d.getUTCHours();
      bars.push(mk(t, p, p + 0.25, p - 0.25, p));
    }
    const fibs = timeRangeFib(bars, { ...DEFAULT_FIB, days: 10 }, Date.UTC(2026, 2, 10));
    const byKey = Object.fromEntries(fibs.map((f) => [f.key, f]));
    // EST: 00:00 NY = 05:00 UTC, 09:30 NY = 14:30 UTC.
    expect(byKey['2026-03-06'].startTs).toBe(Date.UTC(2026, 2, 6, 5));
    expect(byKey['2026-03-06'].endTs).toBe(Date.UTC(2026, 2, 6, 14, 30));
    // DST day (Mar 8): opens in EST, closes in EDT (09:30 EDT = 13:30 UTC).
    expect(byKey['2026-03-08'].startTs).toBe(Date.UTC(2026, 2, 8, 5));
    expect(byKey['2026-03-08'].endTs).toBe(Date.UTC(2026, 2, 8, 13, 30));
    expect(byKey['2026-03-08'].dayEndTs).toBe(Date.UTC(2026, 2, 9, 4));
    // EDT: 00:00 NY = 04:00 UTC.
    const m9 = byKey['2026-03-09'];
    expect(m9.startTs).toBe(Date.UTC(2026, 2, 9, 4));
    expect(m9.high).toBe(1000 + 900 + 13 + 0.25); // last bar inside starts 13:00 UTC
    expect(m9.low).toBe(1000 + 900 + 4 - 0.25);
    expect(m9.up).toBe(true);
    expect(m9.levels.find((l) => l.r === 0.5)!.price).toBeCloseTo((m9.high + m9.low) / 2);
    expect(m9.levels.filter((l) => l.ext)).toHaveLength(DEFAULT_FIB.ext.length);
    // One fib per local day (06, 07, 08, 09) — the 10th has no bars inside the window.
    expect(fibs.map((f) => f.key)).toEqual(['2026-03-06', '2026-03-07', '2026-03-08', '2026-03-09']);
  });
});

describe('failed auction & untested session levels', () => {
  it('marks FA when a probe above a swing high closes back inside without follow-through, then FAE', () => {
    // swing high 110 at bar 3 (pivot 2), probe to 112 closing 108 at bar 7, FAE probe to 113 closing 109 at bar 11.
    const hc: Array<[number, number, number]> = [
      [104, 102, 103],
      [106, 103, 105],
      [108, 105, 107],
      [110, 106, 107],
      [108, 104, 105],
      [106, 103, 104],
      [107, 104, 106],
      [112, 106, 108], // FA probe
      [109, 105, 106],
      [108, 104, 105],
      [107, 104, 106],
      [113, 107, 109], // FAE probe
      [110, 106, 107],
      [109, 105, 106],
    ];
    const bars = hc.map(([h, l, c], i) => mk(T0 + i * 5 * MIN, (h + l) / 2, h, l, c));
    const fa = failedAuctions(bars, { pivot: 2, confirm: 2 });
    const highs = fa.filter((m) => m.side === 'high');
    expect(highs.map((m) => [m.kind, m.i, m.price, m.ref])).toEqual([
      ['FA', 7, 112, 110],
      ['FAE', 11, 113, 112],
    ]);
    // Not decidable before the confirm bars exist.
    expect(failedAuctions(bars.slice(0, 9), { pivot: 2, confirm: 2 }).some((m) => m.i === 7)).toBe(false);
  });

  it('projects session highs/lows until traded through', () => {
    const ny = { id: 'ny', label: 'NY', tz: 'America/New_York', start: '09:30', end: '16:00', color: '#fff', on: true };
    const base = Date.UTC(2026, 2, 2, 14, 30); // 09:30 EST
    const bars = [mk(base, 100, 105, 95, 100), mk(base + HOUR, 100, 104, 97, 100), mk(base + 7 * HOUR, 100, 104, 99, 100), mk(base + 8 * HOUR, 100, 106, 99, 104)];
    const lv = untestedSessionLevels(bars, [ny], 5, base + 9 * HOUR);
    const hi = lv.find((l) => l.side === 'high')!;
    const lo = lv.find((l) => l.side === 'low')!;
    expect([hi.price, lo.price]).toEqual([105, 95]);
    expect(hi.fromTs).toBe(Date.UTC(2026, 2, 2, 21));
    expect(hi.testedTs).toBe(base + 8 * HOUR);
    expect(lo.testedTs).toBeUndefined();
  });
});
