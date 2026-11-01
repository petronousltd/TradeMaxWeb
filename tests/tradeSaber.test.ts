import { describe, expect, it } from 'vitest';
import { INDICATOR_MAP, Ohlcv, runIndicator } from '../src/indicators/library';
import { autoQty, insideBar, multiSeriesHL, orb, pullback, reversalBar, TRADESABER_INDICATORS, tickOf, ttmSqueeze } from '../src/indicators/tradeSaber';

/** Bars from [open, high, low, close] rows, 5-minute spacing from `t0`. */
function bars(rows: Array<[number, number, number, number]>, t0 = Date.UTC(2026, 9, 27, 13, 0), step = 300_000, vol = 100): Ohlcv {
  return {
    time: rows.map((_, i) => t0 + i * step),
    open: rows.map((r) => r[0]),
    high: rows.map((r) => r[1]),
    low: rows.map((r) => r[2]),
    close: rows.map((r) => r[3]),
    volume: rows.map(() => vol),
    delta: rows.map(() => 0),
  };
}

/** Deterministic random walk with 0.25 ticks. */
function walk(n: number, seed = 7, t0 = Date.UTC(2026, 9, 26, 0, 0), step = 300_000): Ohlcv {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const rows: Array<[number, number, number, number]> = [];
  let p = 20_000;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = Math.round((o + (rnd() - 0.5) * 20) * 4) / 4;
    const h = Math.max(o, c) + Math.round(rnd() * 8 * 4) / 4;
    const l = Math.min(o, c) - Math.round(rnd() * 8 * 4) / 4;
    rows.push([o, h, l, c]);
    p = c;
  }
  const d = bars(rows, t0, step);
  d.volume = d.volume.map((_, i) => 100 + ((i * 37) % 250));
  return d;
}

const slice = (d: Ohlcv, n: number): Ohlcv => ({
  time: d.time.slice(0, n),
  open: d.open.slice(0, n),
  high: d.high.slice(0, n),
  low: d.low.slice(0, n),
  close: d.close.slice(0, n),
  volume: d.volume.slice(0, n),
  delta: d.delta.slice(0, n),
});

describe('TradeSaber pack: registration', () => {
  it('every indicator is in the library under the TradeSaber category and computes on real-looking data', () => {
    const d = walk(600);
    for (const def of TRADESABER_INDICATORS) {
      expect(INDICATOR_MAP.get(def.id)).toBe(def);
      expect(def.category).toBe('TradeSaber');
      const out = runIndicator(def, d);
      for (const o of def.outputs) expect(out[o.id], `${def.id}.${o.id}`).toHaveLength(600);
    }
  });

  it('no look-ahead: values for a prefix never change when more bars arrive', () => {
    const d = walk(500, 11);
    for (const def of TRADESABER_INDICATORS) {
      const full = runIndicator(def, d);
      const part = runIndicator(def, slice(d, 300));
      for (const o of def.outputs) {
        const a = full[o.id].slice(0, 300).map((x) => (Number.isNaN(x) ? 'na' : +x.toFixed(8)));
        const b = part[o.id].map((x) => (Number.isNaN(x) ? 'na' : +x.toFixed(8)));
        expect(a, `${def.id}.${o.id}`).toEqual(b);
      }
    }
  });

  it('auto tick size from the data', () => {
    expect(tickOf(walk(200))).toBe(0.25);
    expect(tickOf(walk(200), 0.1)).toBe(0.1);
  });
});

describe('TradeSaber pack: bar patterns', () => {
  it('inside bar: +1 green, −1 red, 0 when it breaks the prior range', () => {
    const d = bars([
      [10, 12, 8, 11],
      [10, 11.5, 8.5, 11], // inside, green
      [11, 11.4, 8.6, 9], // inside the previous (inside) bar, red
      [9, 13, 8, 12], // outside
    ]);
    expect(insideBar(d, 0, 0, 0, 0.25)).toEqual([0, 1, -1, 0]);
  });

  it('reversal bar: simple colour flip and wick sweep', () => {
    const d = bars([
      [12, 12.5, 10, 10.5], // red
      [10.5, 12, 9.5, 11.8], // green: sweeps the prior low by 2 ticks, closes above the prior close
      [11.8, 12.2, 11, 11.2], // red after green
    ]);
    expect(reversalBar(d, false, 0, 0, 0, 0.25)).toEqual([0, 1, -1]);
    expect(reversalBar(d, true, 0, 0, 1, 0.25)).toEqual([0, 1, 0]);
    expect(reversalBar(d, true, 0, 0, 3, 0.25)).toEqual([0, 0, 0]); // the sweep is only 2 ticks
  });

  it('pullback trigger fires on an N-tick dip after a green bar', () => {
    const d = bars([
      [10, 11, 9.75, 10.75], // green
      [10.75, 10.9, 9.25, 9.5], // low 9.25 = 2 ticks below 9.75 → +1
      [9.5, 10.25, 9.4, 9.6], // after a red bar the high must exceed 10.9 by N ticks → no
    ]);
    expect(pullback(d, 2, 0.25)).toEqual([0, 1, 0]);
    expect(pullback(d, 3, 0.25)).toEqual([0, 0, 0]);
  });
});

describe('TradeSaber pack: ORB', () => {
  it('range from 09:30–09:45 New York, levels only once complete, ±1 breakout and ±2 re-entry codes', () => {
    // 2026-10-27 is EDT (UTC−4): 09:30 New York = 13:30 UTC. 5-minute bars from 13:30 UTC.
    const d = bars(
      [
        [100, 102, 99, 101], // 09:30
        [101, 103, 100, 102], // 09:35
        [102, 102.5, 98, 99], // 09:40 → range 98…103
        [99, 101, 98.5, 100], // 09:45 inside
        [100, 104, 100, 103.5], // closes above the high → +1
        [103.5, 103.6, 101, 102], // back inside from above → −2
      ],
      Date.UTC(2026, 9, 27, 13, 30),
    );
    const r = orb(d, { start: '09:30', end: '09:45', tz: 'America/New_York', mid: 0.5, q: 0.25, t1: 1, t2: 2, showMid: false, showQ: false, showT1: false, showT2: false });
    expect(r.hi.slice(0, 3).every(Number.isNaN)).toBe(true); // forming: not drawn
    expect([r.hi[3], r.lo[3]]).toEqual([103, 98]);
    expect(r.signal).toEqual([0, 0, 0, 0, 1, -2]);
  });
});

describe('TradeSaber pack: multi-series levels', () => {
  it('previous 60m high / low come from the last completed hour only', () => {
    // 12 five-minute bars = one hour (13:00–13:55 UTC), then the next hour starts.
    const rows: Array<[number, number, number, number]> = [];
    for (let i = 0; i < 14; i++) rows.push([10, 10 + i, 10 - i, 10]);
    const d = bars(rows, Date.UTC(2026, 9, 27, 13, 0));
    const r = multiSeriesHL(d, 'UTC');
    expect(r.h60[11]).toBeNaN(); // still inside the first hour
    expect(r.h60[12]).toBe(21); // first hour's high = 10 + 11
    expect(r.l60[13]).toBe(-1);
    expect(r.cdh[13]).toBe(23); // current day so far
  });
});

describe('TradeSaber pack: fixes against the originals', () => {
  it('AutoQTY sizes by ticks and rounds down, so $ risk never exceeds the budget', () => {
    // FX-like prices: a 20-pip stop must be sized (the original tested the distance in price points → always qty 1).
    const d = bars([
      [1.1, 1.101, 1.0995, 1.1005],
      [1.1005, 1.1012, 1.0992, 1.101],
      [1.101, 1.1015, 1.1, 1.1012],
    ]);
    const o = { entryRange: 1, stopRange: 2, entryFrom: 1, stopFrom: 1, entryTicks: 0, stopTicks: 0, maxQty: 100, fromClose: false, pointValue: 100_000, tick: 0.0001, minStopTicks: 2 };
    const r = autoQty(d, { ...o, risk: 150, rr: 2 });
    // Entry = high of bar 1 = 1.1012; stop = lowest low of bars 0–1 = 1.0992 → 20 ticks × $10 = $200 per unit.
    expect(r.longEntry[2]).toBeCloseTo(1.1012, 6);
    expect(r.longStop[2]).toBeCloseTo(1.0992, 6);
    expect(r.rrLong[2]).toBeCloseTo(1.1052, 6);
    expect(r.longQty[2]).toBe(1); // $150 budget < $200 per unit → the minimum of 1
    const big = autoQty(d, { ...o, risk: 1000, rr: 1 });
    expect(big.longQty[2]).toBe(5); // floor(1000 / 200)
    expect(big.longQty[2] * 200).toBeLessThanOrEqual(1000);
  });

  it('TTM Squeeze only emits an exit for the side that is open and resets codes every bar', () => {
    const d = walk(800, 3);
    const r = ttmSqueeze(d, 21, 2, 21, 2, 14, 14);
    let side = 0;
    for (const s of r.signal) {
      if (s === 1 || s === -1) side = s;
      else if (s === 2) {
        expect(side).toBe(1);
        side = 0;
      } else if (s === -2) {
        expect(side).toBe(-1);
        side = 0;
      } else expect(s).toBe(0);
    }
    expect(r.signal.some((s) => s !== 0)).toBe(true);
  });
});
