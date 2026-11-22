// Audit of Stops Tracker against Pack 7 (PROMPT_Stops_Tracker.md + reference frames).
import { describe, expect, it } from 'vitest';
import {
  accumulate,
  DEFAULT_ACCUM,
  DEFAULT_EST,
  DEFAULT_HUNT,
  DEFAULT_MBO,
  DEFAULT_RUN_FILTERS,
  fmtStop,
  MboEvent,
  MboStopClassifier,
  poolFired,
  StopPool,
  StopRun,
  StopRunGrouper,
  StopTrade,
} from '../src/indicators/stopsTracker';

let seq = 0;
const ev = (o: Partial<MboEvent> & Pick<MboEvent, 'action'>): MboEvent => ({ ts: 0, seq: ++seq, side: 'N', price: 0, size: 0, orderId: '0', flags: 0, ...o });
const T = (ts: number, side: 'B' | 'A', price: number, size: number, orderId: string, extra: Partial<MboEvent> = {}) => ev({ action: 'T', ts, side, price, size, orderId, ...extra });
const classify = (events: MboEvent[]): StopTrade[] => {
  const out: StopTrade[] = [];
  const c = new MboStopClassifier((t) => out.push(t), DEFAULT_MBO);
  for (const e of events) c.push(e);
  c.flush();
  return out;
};
const st = (ts: number, price: number, size: number, side: 'BUY' | 'SELL', id: string): StopTrade => ({ ts, price, size, side, aggressor: id });

describe('Pack 7 defaults (§3, §4, §6)', () => {
  it('run filters, chain window, EST thresholds, accumulator and signal defaults match the pack', () => {
    expect(DEFAULT_MBO.chainMs).toBe(2);
    expect(DEFAULT_RUN_FILTERS).toEqual({ maxWindowMs: 250, maxRangeTicks: 20, minVolume: 50, minRangeTicks: 0, minStopsCount: 2, maxStopsCount: 0, onlyMultiLevel: false });
    expect([DEFAULT_EST.minPrints, DEFAULT_EST.windowMs, DEFAULT_EST.minLevels, DEFAULT_EST.nearTicks]).toEqual([15, 300, 3, 2]);
    expect(DEFAULT_ACCUM.mode).toBe('EXPONENTIAL');
    expect(DEFAULT_ACCUM.halfLife).toBe(3);
    expect(DEFAULT_HUNT.k).toBe(3);
    expect(DEFAULT_HUNT.targetR).toBe(2);
  });
});

describe('§3a stop classification', () => {
  it('a never-rested aggressor chained within 2 ms at / through the previous price is a stop; the initiator is not', () => {
    const out = classify([T(1000, 'A', 100, 10, 'mkt'), T(1001, 'A', 99.75, 20, 's1'), T(1002, 'A', 99.5, 30, 's2')]);
    expect(out.map((t) => t.aggressor)).toEqual(['s1', 's2']);
    expect(out.every((t) => t.side === 'SELL')).toBe(true);
  });
  it('an order with a prior resting Add, a print outside chainMs, or the wrong side is not a stop', () => {
    const out = classify([
      ev({ action: 'A', ts: 900, side: 'A', price: 99.75, size: 5, orderId: 'rest' }),
      T(1000, 'A', 100, 10, 'mkt'),
      T(1001, 'A', 99.75, 5, 'rest'),
      T(1001.5, 'B', 99.75, 5, 'wrong'),
      T(1010, 'A', 99.5, 5, 'late'),
    ]);
    expect(out).toEqual([]);
  });
  it('the exchange stop flag wins over inference', () => {
    const out = classify([T(1000, 'B', 100, 10, 'mkt'), T(1001, 'B', 100.25, 5, 'f', { stop: false }), T(5000, 'B', 101, 7, 'x', { stop: true })]);
    expect(out.map((t) => t.aggressor)).toEqual(['x']);
  });
});

describe('§3b run grouping', () => {
  it('window is measured from the run’s FIRST trade (250 ms), not the previous one', () => {
    const g = new StopRunGrouper(DEFAULT_RUN_FILTERS, 0.25);
    g.add(st(0, 100, 30, 'SELL', 'a'));
    g.add(st(200, 99.75, 30, 'SELL', 'b'));
    const third = g.add(st(260, 99.5, 30, 'SELL', 'c')); // 60 ms after the previous, 260 ms after the first
    expect(third.run.stopsCount).toBe(1);
    expect(g.runs).toHaveLength(1);
    expect(g.runs[0]).toMatchObject({ side: 'SELL', volume: 60, stopsCount: 2, priceFrom: 100, priceTo: 99.75, startTs: 0, endTs: 200 });
    expect(g.runs[0].vwap).toBeCloseTo(99.875, 9);
  });
  it('range limit 20 ticks: a 21-tick spread starts a new run', () => {
    const g = new StopRunGrouper(DEFAULT_RUN_FILTERS, 0.25);
    g.add(st(0, 100, 30, 'SELL', 'a'));
    expect(g.add(st(10, 95, 30, 'SELL', 'b')).run.stopsCount).toBe(2); // 20 ticks
    expect(g.add(st(20, 94.75, 30, 'SELL', 'c')).run.stopsCount).toBe(1); // 21 ticks
  });
  it('filters (min volume 50, min 2 stops) and the alert fires once per run', () => {
    const g = new StopRunGrouper(DEFAULT_RUN_FILTERS, 0.25);
    const a = g.add(st(0, 100, 149, 'SELL', 'a'));
    expect(a.passedNow).toBe(false); // 1 stop < minStopsCount 2
    const b = g.add(st(5, 99.75, 1, 'SELL', 'b'));
    expect(b.passedNow).toBe(true);
    const c = g.add(st(6, 99.5, 1, 'SELL', 'c'));
    expect(c.passedNow).toBe(false); // de-duplicated
    const g2 = new StopRunGrouper(DEFAULT_RUN_FILTERS, 0.25);
    g2.add(st(0, 100, 20, 'BUY', 'a'));
    expect(g2.add(st(1, 100.25, 20, 'BUY', 'b')).passedNow).toBe(false); // 40 < 50 contracts
  });
});

describe('§4 accumulators', () => {
  it('EXPONENTIAL: S(t) = S(t−1)·0.5^(1/3) + run — a 149 run halves every 3 bars', () => {
    const sell = [149, 0, 0, 0, 0, 0, 0];
    const r = accumulate(sell, sell.map(() => 0), DEFAULT_ACCUM);
    expect(r.sell[0]).toBe(149);
    expect(r.sell[3]).toBeCloseTo(74.5, 9);
    expect(r.sell[6]).toBeCloseTo(37.25, 9);
    // sawtooth: instant jump on a new run
    const r2 = accumulate([149, 0, 0, 100], [0, 0, 0, 0], DEFAULT_ACCUM);
    expect(r2.sell[3]).toBeCloseTo(74.5 + 100, 9);
  });
  it('SAME_SIDE_SUM: one side accumulates until the other side prints', () => {
    const r = accumulate([10, 0, 5, 0], [0, 0, 0, 3], { mode: 'SAME_SIDE_SUM', halfLife: 3, period: 20 });
    expect(r.sell).toEqual([10, 10, 15, 0]);
    expect(r.buy).toEqual([0, 0, 0, 3]);
  });
  it('crosshair values format like the reference labels: 149 and 6.08', () => {
    expect(fmtStop(149)).toBe('149');
    expect(fmtStop(6.08)).toBe('6.08');
  });
});

describe('§5 stop pools dim once swept AND a stop run fired there', () => {
  const starts = [0, 60_000, 120_000, 180_000];
  const pool: StopPool = { kind: 'low', price: 100, i: 0, from: 1, sweptAt: 2 };
  const run = (o: Partial<StopRun>): StopRun => ({ id: 1, side: 'SELL', volume: 149, stopsCount: 6, priceFrom: 100, priceTo: 99.5, low: 99.5, high: 100, startTs: 125_000, endTs: 125_100, vwap: 99.8, levels: 3, est: false, ...o });
  it('swept with a SELL run through the low → dimmed', () => {
    expect(poolFired(pool, [run({})], starts)).toBe(true);
  });
  it('swept but no run (or a run before the sweep / wrong side / not through the level) → stays bright', () => {
    expect(poolFired(pool, [], starts)).toBe(false);
    expect(poolFired(pool, [run({ startTs: 30_000 })], starts)).toBe(false);
    expect(poolFired(pool, [run({ side: 'BUY' })], starts)).toBe(false);
    expect(poolFired(pool, [run({ low: 100.25 })], starts)).toBe(false);
    expect(poolFired({ ...pool, sweptAt: undefined }, [run({})], starts)).toBe(false);
  });
  it('mirror: a swept high needs a BUY run at / above it', () => {
    const hi: StopPool = { kind: 'high', price: 110, i: 0, from: 1, sweptAt: 1 };
    expect(poolFired(hi, [run({ side: 'BUY', high: 110.5, low: 110, startTs: 70_000 })], starts)).toBe(true);
    expect(poolFired(hi, [run({ side: 'SELL', high: 110.5, startTs: 70_000 })], starts)).toBe(false);
  });
});
