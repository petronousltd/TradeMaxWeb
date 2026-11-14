import { describe, expect, it } from 'vitest';
import {
  accumulate,
  DEFAULT_RUN_FILTERS,
  EstimatedStopDetector,
  fmtStop,
  livePools,
  MboEvent,
  MboStopClassifier,
  passesFilters,
  perBar,
  PoolBar,
  RunFilters,
  stopHuntSignals,
  stopPools,
  StopRun,
  StopRunGrouper,
  StopTrade,
} from '../src/indicators/stopsTracker';
import { MboBook, parseDbn, parseMboCsv, parseMboFile } from '../src/feeds/mbo';

let seq = 0;
const ev = (o: Partial<MboEvent> & Pick<MboEvent, 'action'>): MboEvent => ({ ts: 0, seq: ++seq, side: 'N', price: 0, size: 0, orderId: '0', flags: 0, ...o });
const T = (ts: number, side: 'B' | 'A', price: number, size: number, orderId: string, extra: Partial<MboEvent> = {}) => ev({ action: 'T', ts, side, price, size, orderId, ...extra });

function classify(events: MboEvent[], chainMs = 2): StopTrade[] {
  const out: StopTrade[] = [];
  const c = new MboStopClassifier((t) => out.push(t), { chainMs, reorderWindow: 64 });
  for (const e of events) c.push(e);
  c.flush();
  return out;
}

describe('MBO stop classification', () => {
  it('chained aggressors that never rested, at or through the trigger price, are stops (positive)', () => {
    const out = classify([
      ev({ action: 'A', ts: 0, side: 'B', price: 100, size: 30, orderId: 'r1' }), // resting bid
      T(10, 'A', 100, 5, 'mkt'), // initiator: a market sell
      T(10.5, 'A', 100, 20, 's1'), // elected sell stop at the same price
      T(11, 'A', 99.75, 10, 's2'), // another stop, through the level
    ]);
    expect(out.map((t) => [t.aggressor, t.side, t.size])).toEqual([
      ['s1', 'SELL', 20],
      ['s2', 'SELL', 10],
    ]);
  });

  it('negative cases: the initiator, a known resting order, the wrong side, a new matching event, no order id', () => {
    const out = classify([
      ev({ action: 'A', ts: 0, side: 'A', price: 101, size: 5, orderId: 'rest' }),
      T(10, 'A', 100, 5, 'mkt'), // initiator — not a stop
      T(10.5, 'A', 100, 5, 'rest'), // was resting in the book — not a stop
      T(11, 'B', 100.25, 5, 'x'), // buy aggressor in a falling chain — not a stop
      T(20, 'A', 99.5, 5, 'late'), // 9 ms later: a new matching event (its initiator) — not a stop
      T(20.5, 'A', 99.5, 5, '0'), // no order id: cannot be classified
    ]);
    expect(out).toEqual([]);
  });

  it('a buy stop after an up-tick; the exchange stop flag wins over the inference', () => {
    const out = classify([
      T(0, 'B', 100, 1, 'a'),
      T(5, 'B', 100.25, 1, 'init'),
      T(5.5, 'B', 100.5, 7, 'bs1'),
      T(30, 'A', 99, 3, 'flagged', { stop: true }), // initiator, but flagged by the exchange
      T(30.5, 'A', 99, 3, 'notstop', { stop: false }),
    ]);
    expect(out.map((t) => t.aggressor)).toEqual(['bs1', 'flagged']);
  });

  it('handles out-of-order packets by sequence number', () => {
    const ordered = [T(10, 'A', 100, 5, 'mkt'), T(10.5, 'A', 100, 20, 's1'), T(11, 'A', 99.75, 10, 's2')];
    const shuffled = [ordered[2], ordered[0], ordered[1]];
    expect(classify(shuffled).map((t) => t.aggressor)).toEqual(classify(ordered).map((t) => t.aggressor));
  });
});

const st = (ts: number, price: number, size: number, side: 'BUY' | 'SELL' = 'SELL', id?: string): StopTrade => ({ ts, price, size, side, aggressor: id ?? `${ts}` });
const F = (f: Partial<RunFilters> = {}): RunFilters => ({ ...DEFAULT_RUN_FILTERS, minVolume: 0, minStopsCount: 1, ...f });

describe('run grouping', () => {
  it('measures the window from the run’s FIRST trade', () => {
    const g = new StopRunGrouper(F({ maxWindowMs: 250 }), 0.25);
    g.add(st(0, 100, 10));
    g.add(st(200, 99.75, 10));
    g.add(st(260, 99.5, 10)); // 260 ms after the first: a new run although only 60 ms after the previous trade
    g.closeAll();
    expect(g.runs.map((r) => r.volume)).toEqual([20, 10]);
    expect(g.runs[0]).toMatchObject({ side: 'SELL', priceFrom: 100, priceTo: 99.75, stopsCount: 2, levels: 2, vwap: 99.875 });
  });

  it('splits on the range limit and keeps sides apart', () => {
    const g = new StopRunGrouper(F({ maxRangeTicks: 4 }), 0.25);
    g.add(st(0, 100, 5));
    g.add(st(10, 101, 5, 'BUY'));
    g.add(st(20, 99, 5)); // 4 ticks from 100: still the same run
    g.add(st(30, 98.75, 5)); // 5 ticks: new run
    g.closeAll();
    expect(g.runs.map((r) => `${r.side}:${r.volume}`).sort()).toEqual(['BUY:5', 'SELL:10', 'SELL:5']);
  });

  it('filters: volume, stops count (min / max), range and multi-level; passedNow fires exactly once', () => {
    const run = (o: Partial<StopRun>): StopRun => ({ id: 1, side: 'SELL', volume: 100, stopsCount: 3, priceFrom: 100, priceTo: 99, low: 99, high: 100, startTs: 0, endTs: 1, vwap: 99.5, levels: 2, est: false, ...o });
    const f = F({ minVolume: 50, minStopsCount: 2, maxStopsCount: 5, minRangeTicks: 2, onlyMultiLevel: true });
    expect(passesFilters(run({}), f, 0.25)).toBe(true);
    expect(passesFilters(run({ volume: 49 }), f, 0.25)).toBe(false);
    expect(passesFilters(run({ stopsCount: 1 }), f, 0.25)).toBe(false);
    expect(passesFilters(run({ stopsCount: 6 }), f, 0.25)).toBe(false);
    expect(passesFilters(run({ low: 99.75 }), f, 0.25)).toBe(false); // 1 tick
    expect(passesFilters(run({ levels: 1 }), f, 0.25)).toBe(false);

    const g = new StopRunGrouper(F({ minVolume: 30, minStopsCount: 2 }), 0.25);
    const fired = [g.add(st(0, 100, 20, 'SELL', 'a')), g.add(st(5, 100, 20, 'SELL', 'b')), g.add(st(9, 99.75, 20, 'SELL', 'c'))].map((x) => x.passedNow);
    expect(fired).toEqual([false, true, false]);
  });
});

describe('accumulators', () => {
  it('EXPONENTIAL: half-life decay maths', () => {
    const a = accumulate([100, 0, 0, 0, 0, 0], [0, 0, 6, 0, 0, 0], { mode: 'EXPONENTIAL', halfLife: 3, period: 20 });
    expect(a.sell[0]).toBe(100);
    expect(a.sell[3]).toBeCloseTo(50, 9); // one half-life later
    expect(a.sell[1]).toBeCloseTo(100 * Math.pow(0.5, 1 / 3), 9);
    expect(a.buy[2]).toBe(6);
  });
  it('SUM, RESET, SLIDING and SAME_SIDE_SUM', () => {
    const s = [10, 20, 0, 5];
    const b = [0, 0, 7, 0];
    expect(accumulate(s, b, { mode: 'SUM', halfLife: 3, period: 2 }).sell).toEqual([10, 30, 30, 35]);
    expect(accumulate(s, b, { mode: 'RESET', halfLife: 3, period: 2 }).sell).toEqual([10, 30, 0, 5]);
    expect(accumulate(s, b, { mode: 'SLIDING', halfLife: 3, period: 2 }).sell).toEqual([10, 30, 20, 5]);
    const ss = accumulate(s, b, { mode: 'SAME_SIDE_SUM', halfLife: 3, period: 2 });
    expect(ss.sell).toEqual([10, 30, 0, 5]); // reset when buy stops printed
    expect(ss.buy).toEqual([0, 0, 7, 0]); // reset when sell stops printed again
  });
  it('per-bar totals in contracts or stop counts', () => {
    const runs = [{ side: 'SELL', volume: 149, stopsCount: 6, startTs: 61_000 } as StopRun, { side: 'BUY', volume: 6.08, stopsCount: 2, startTs: 125_000 } as StopRun];
    expect(perBar(runs, [0, 60_000, 120_000], 60_000, 'contracts')).toEqual({ sell: [0, 149, 0], buy: [0, 0, 6.08] });
    expect(perBar(runs, [0, 60_000, 120_000], 60_000, 'stops').sell).toEqual([0, 6, 0]);
  });
});

describe('estimated mode', () => {
  const burst = (t0: number, from: number, n: number, step: number, side: 'buy' | 'sell' = 'sell') =>
    Array.from({ length: n }, (_, i) => ({ ts: t0 + i * 10, price: +(from + (side === 'sell' ? -1 : 1) * Math.floor(i / 4) * step).toFixed(2), size: 1, side }));
  it('flags a fast multi-level burst that breaks a swing low (once per level)', () => {
    const got: Array<[StopTrade, number]> = [];
    const d = new EstimatedStopDetector({ minPrints: 15, windowMs: 300, minLevels: 3, nearTicks: 2 }, 0.1, (t, l) => got.push([t, l]));
    d.setLevels([], [100]);
    for (const t of burst(0, 100.1, 16, 0.1)) d.onTrade(t);
    expect(got.length).toBe(16);
    expect(got.every(([t, l]) => t.side === 'SELL' && l === 100)).toBe(true);
    got.length = 0;
    for (const t of burst(10_000, 100.1, 16, 0.1)) d.onTrade(t); // same level again: already used
    expect(got.length).toBe(0);
  });
  it('ignores slow prints, single-level bursts and bursts that started far beyond the level', () => {
    const got: StopTrade[] = [];
    const d = new EstimatedStopDetector({ minPrints: 15, windowMs: 300, minLevels: 3, nearTicks: 2 }, 0.1, (t) => got.push(t));
    d.setLevels([], [100]);
    for (const t of burst(0, 100.1, 16, 0.1).map((x, i) => ({ ...x, ts: i * 100 }))) d.onTrade(t); // too slow
    for (const t of burst(50_000, 99.95, 16, 0)) d.onTrade(t); // one level
    d.setLevels([], [101]);
    for (const t of burst(90_000, 100.5, 16, 0.1)) d.onTrade(t); // began 5 ticks below 101
    expect(got).toEqual([]);
  });
});

describe('estimated mode adapts to thin feeds', () => {
  it('a busy feed keeps the tested 15 prints / 300 ms', () => {
    const d = new EstimatedStopDetector({ minPrints: 15, windowMs: 300, minLevels: 3, nearTicks: 2, adaptive: true }, 0.1, () => undefined);
    d.setLevels([], []);
    // 20 prints per 100 ms, alternating sides, dense same-side clusters in the tail.
    for (let i = 0; i < 6000; i++) d.onTrade({ ts: i * 5, price: 100 + (i % 7) * 0.1, size: 1, side: i % 3 === 0 ? 'buy' : 'sell' });
    expect(d.effective).toMatchObject({ minPrints: 15, windowMs: 300, learning: false });
  });

  it('a thin quote feed (a print every ~150 ms) widens the window and lowers the count, and then catches the burst', () => {
    const got: StopTrade[] = [];
    const d = new EstimatedStopDetector({ minPrints: 15, windowMs: 300, minLevels: 3, nearTicks: 2, adaptive: true }, 0.01, (t) => got.push(t));
    d.setLevels([], [99]);
    let ts = 0;
    let p = 100;
    // Learning: a calm, two-sided quote stream around 100.
    for (let i = 0; i < 1500; i++) {
      ts += 150;
      p = +(100 + ((i * 7919) % 11) * 0.01 - 0.05).toFixed(2);
      d.onTrade({ ts, price: p, size: 1, side: i % 2 ? 'buy' : 'sell' });
    }
    const e = d.effective;
    expect(e.learning).toBe(false);
    expect(e.windowMs).toBeGreaterThan(300);
    expect(e.windowMs).toBeLessThanOrEqual(2000);
    expect(e.minPrints).toBeLessThan(15);
    expect(e.minPrints).toBeGreaterThanOrEqual(5);
    expect(got).toEqual([]); // calm tape: nothing fires
    // A fast sell burst from 99.01 through the 99 swing low: 10 prints in 450 ms over 5 prices.
    for (let i = 0; i < 10; i++) d.onTrade({ ts: ts + 50 * (i + 1), price: +(99.01 - Math.floor(i / 2) * 0.01).toFixed(2), size: 1, side: 'sell' });
    expect(got.length).toBeGreaterThanOrEqual(e.minPrints);
    expect(got.every((t) => t.side === 'SELL')).toBe(true);
  });
});

describe('stop pools and the stop-hunt reversal', () => {
  const mk = (ls: number[]): PoolBar[] => ls.map((l, i) => ({ t: i * 60_000, o: l + 1, h: l + 2, l, c: l + 1 }));
  it('finds swing lows (pivot 5) and when they were swept; live pools exclude unconfirmed / swept levels', () => {
    const bars = mk([10, 9, 8, 7, 6, 5, 6, 7, 8, 9, 10, 11, 4, 9]);
    const low = stopPools(bars, 5).find((p) => p.kind === 'low')!;
    expect(low).toMatchObject({ price: 5, i: 5, from: 10, sweptAt: 12 });
    expect(livePools([low], 10).lows).toEqual([]); // not yet confirmed at the start of bar 10
    expect(livePools([low], 11).lows).toEqual([5]);
    expect(livePools([low], 12).lows).toEqual([5]); // watched during the sweep bar
    expect(livePools([low], 13).lows).toEqual([]); // swept on bar 12
  });
  it('LONG after a sell-stop run below a swept low and a close back above it', () => {
    const bars = mk([10, 9, 8, 7, 6, 5, 6, 7, 8, 9, 10, 11, 4, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    bars[12] = { t: 12 * 60_000, o: 7, h: 7.5, l: 4, c: 4.5 }; // sweep bar
    bars[13] = { t: 13 * 60_000, o: 4.5, h: 9, l: 4.2, c: 8.8 }; // reclaim: closes above 5
    const pools = stopPools(bars, 5);
    const run: StopRun = { id: 1, side: 'SELL', volume: 149, stopsCount: 6, priceFrom: 5, priceTo: 4.2, low: 4.1, high: 5, startTs: 12 * 60_000 + 5_000, endTs: 12 * 60_000 + 5_200, vwap: 4.6, levels: 5, est: true };
    const pb = perBar([run], bars.map((b) => b.t), 60_000, 'contracts');
    const acc = accumulate(pb.sell, pb.buy, { mode: 'EXPONENTIAL', halfLife: 3, period: 20 });
    const opts = { k: 3, minVolume: 50, needOppositeRise: false, targetR: 2, bufferAtr: 0.1, maxHold: 48 };
    const sigs = stopHuntSignals(bars, [run], pools, acc, 60_000, opts);
    expect(sigs).toHaveLength(1);
    expect(sigs[0]).toMatchObject({ dir: 1, i: 13, sweep: 12, swept: 5, runVolume: 149, entry: 8.8 });
    expect(sigs[0].stop).toBeLessThan(4);
    expect(sigs[0].target).toBeCloseTo(8.8 + 2 * (8.8 - sigs[0].stop), 9);
    // Too small a run, or no run at all → no signal.
    expect(stopHuntSignals(bars, [run], pools, acc, 60_000, { ...opts, minVolume: 500 })).toEqual([]);
    expect(stopHuntSignals(bars, [], pools, acc, 60_000, opts)).toEqual([]);
  });
});

describe('MBO files', () => {
  it('reads a Databento CSV (fixed-point prices, ns times) and rebuilds the book', () => {
    const csv = [
      'ts_recv,ts_event,rtype,publisher_id,instrument_id,action,side,price,size,channel_id,order_id,flags,ts_in_delta,sequence,symbol',
      '1,1700000000000000000,160,1,42,A,B,21400250000000,3,0,11,0,0,1,NQZ6',
      '1,1700000000000500000,160,1,42,A,A,21400500000000,2,0,12,0,0,2,NQZ6',
      '1,1700000000001000000,160,1,42,T,A,21400250000000,1,0,99,0,0,3,NQZ6',
      '1,1700000000001000000,160,1,42,F,B,21400250000000,1,0,11,0,0,4,NQZ6',
    ].join('\n');
    const f = parseMboCsv(csv);
    expect(f.instrument).toBe('NQZ6');
    expect(f.events[2]).toMatchObject({ action: 'T', side: 'A', price: 21400.25, size: 1, orderId: '99', seq: 3 });
    expect(f.events[0].ts).toBe(1_700_000_000_000);
    const book = new MboBook();
    for (const e of f.events) book.apply(e);
    expect(book.snapshot(0)).toEqual({ ts: 0, bids: [[21400.25, 2]], asks: [[21400.5, 2]] });
  });

  it('reads DBN binary MBO records and rejects compressed files', () => {
    const meta = 20;
    const buf = new Uint8Array(8 + meta + 56);
    buf.set([0x44, 0x42, 0x4e, 2]);
    const dv = new DataView(buf.buffer);
    dv.setUint32(4, meta, true);
    const o = 8 + meta;
    buf[o] = 14; // 56 bytes / 4
    buf[o + 1] = 0xa0;
    dv.setUint32(o + 4, 7, true);
    dv.setBigUint64(o + 8, 1_700_000_000_123_000_000n, true);
    dv.setBigUint64(o + 16, 555n, true);
    dv.setBigInt64(o + 24, 21_398_500_000_000n, true);
    dv.setUint32(o + 32, 4, true);
    buf[o + 38] = 'T'.charCodeAt(0);
    buf[o + 39] = 'A'.charCodeAt(0);
    dv.setUint32(o + 52, 9, true);
    const f = parseDbn(buf);
    expect(f.events).toEqual([{ ts: 1_700_000_000_123, seq: 9, action: 'T', side: 'A', price: 21398.5, size: 4, orderId: '555', flags: 0 }]);
    expect(parseMboFile(buf).format).toBe('dbn');
    expect(() => parseDbn(new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0, 0, 0, 0]))).toThrow(/zstd/);
  });
});

describe('formatting', () => {
  it('formats like the reference labels', () => {
    expect(fmtStop(149)).toBe('149');
    expect(fmtStop(6.08)).toBe('6.08');
    expect(fmtStop(12_400)).toBe('12.4K');
  });
});
