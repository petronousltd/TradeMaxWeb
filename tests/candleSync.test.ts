import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppConfig, OrderflowApp } from '../src/app';
import { applyTrade, FootprintAggregator, isEmptyBar, newBar, reconcileBars } from '../src/core/footprint';
import { FootprintBar, PriceGrid, Trade } from '../src/core/types';
import { FeedBase } from '../src/feeds/feed';
import { candleToBar, fetchHistoryBars } from '../src/feeds/history';
import { VestFeed } from '../src/feeds/vest';
import { DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK } from '../src/strategy/risk';

const M = 60_000;
const grid = new PriceGrid(0.0001);
const cfg = (): AppConfig => ({ timeframeMs: M, rowSize: 0.0001, strategy: { ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' }, risk: DEFAULT_RISK, bookAbsorption: {} as AppConfig['bookAbsorption'] });
const tr = (ts: number, price: number, size = 1): Trade => ({ ts, price, size, side: 'buy' });
/** Continuous candles like Vest's (open = previous close), zero volume. */
const candles = (t0: number, n: number, p0 = 0.555, step = 0.0001): FootprintBar[] =>
  Array.from({ length: n }, (_, i) => {
    const o = p0 + i * step;
    const c = o + step;
    return candleToBar({ t: t0 + i * M, o, h: c + step / 2, l: o - step / 2, c, v: 0 }, grid);
  });

afterEach(() => vi.unstubAllGlobals());

describe('reconcileBars: trade-built bars vs the venue candles', () => {
  it('print-less bars take the candle; bars with prints take its open / close and the wider range', () => {
    const fp = new FootprintAggregator(grid, M, 3000);
    fp.fillGapMs = 3_600_000;
    fp.add(tr(0, 0.5551));
    fp.add(tr(4 * M + 5_000, 0.5562)); // minutes 1-3 become flat placeholders at 0.5551
    expect(fp.bars.slice(1, 4).every((b) => isEmptyBar(b) && b.high === b.low)).toBe(true);
    const cs = candles(0, 5);
    expect(reconcileBars(fp.bars, cs)).toBe(5);
    for (let i = 1; i < 4; i++) expect(fp.bars[i]).toMatchObject({ open: cs[i].open, high: cs[i].high, low: cs[i].low, close: cs[i].close, volume: 0 });
    // Bar 4 had a print at 0.5562 above its candle: candle open / close, the print stays inside the range.
    expect(fp.bars[4]).toMatchObject({ open: cs[4].open, close: cs[4].close, high: 0.5562, low: cs[4].low, volume: 1 });
    // No jumps: every bar opens at the previous close.
    for (let i = 1; i < fp.bars.length; i++) expect(fp.bars[i].open).toBeCloseTo(fp.bars[i - 1].close, 12);
  });

  it('a forming candle gives a bar with prints its open and extremes, not its close; printBars = false leaves bars with prints exact; same data = no change', () => {
    const cs = candles(0, 3);
    const traded = newBar(0, 0.5);
    applyTrade(traded, tr(1000, 0.5), grid);
    const empty = newBar(2 * M, 0.5);
    expect(reconcileBars([traded, empty], cs, 2 * M, false)).toBe(1);
    expect(traded).toMatchObject({ open: 0.5, high: 0.5, low: 0.5, close: 0.5 });
    expect(empty).toMatchObject({ open: cs[2].open, close: cs[2].close });
    const traded2 = newBar(M, 0.5);
    applyTrade(traded2, tr(M + 1000, 0.5), grid);
    expect(reconcileBars([traded2], cs, M)).toBe(1); // forming: the candle's open and range, the latest print's close
    expect(traded2).toMatchObject({ open: cs[1].open, high: cs[1].high, low: 0.5, close: 0.5 });
    // Bars already equal to the candles: nothing changes.
    const same = cs.map((c) => ({ ...c, levels: new Map(c.levels) }));
    expect(reconcileBars(same, cs)).toBe(0);
    // Bad candles are ignored.
    expect(reconcileBars([newBar(0, 1)], [{ start: 0, open: NaN, high: 1, low: 1, close: 1 }])).toBe(0);
  });

  it('the first print in a candle-filled bar extends it instead of resetting it (no jump)', () => {
    const b = newBar(0, 0.555);
    reconcileBars([b], [{ start: 0, open: 0.555, high: 0.5556, low: 0.5548, close: 0.5554 }]);
    applyTrade(b, tr(30_000, 0.5545), grid);
    expect(b).toMatchObject({ open: 0.555, high: 0.5556, low: 0.5545, close: 0.5545, volume: 1 });
    // A flat placeholder still opens at its first print, like any new bar.
    const flat = newBar(M, 0.555);
    applyTrade(flat, tr(M + 1000, 0.5561), grid);
    expect(flat).toMatchObject({ open: 0.5561, high: 0.5561, low: 0.5561 });
  });
});

class FakeFeed extends FeedBase {
  readonly name = 'Fake';
  readonly symbol = 'FAKE';
  readonly rowSizeHint = 0.0001;
  readonly hasDepth = false;
  push(t: Trade): void {
    this.emitTrade(t);
  }
  live(): void {
    this.emitStatus('live');
  }
  start(): void {}
  stop(): void {}
}

describe('history replay of a thin market (a few prints, moving candles)', () => {
  it('the bars between the prints follow the candles: no flat run, no jump at the next print', async () => {
    const app = new OrderflowApp(cfg());
    app.derivedClient = undefined;
    const feed = new FakeFeed();
    app.connect(feed, cfg());
    feed.live();
    const T0 = Date.UTC(2026, 10, 12, 6, 0);
    const cs = candles(T0, 20);
    app.beginBackfill();
    const summary = await app.finishBackfill(cs, [tr(T0 + 5 * M, 0.5556), tr(T0 + 15 * M + 10_000, 0.5566)], { yieldFn: async () => {} });
    expect(summary?.exactFrom).toBe(T0 + 5 * M);
    const bars = app.fp.bars;
    const byStart = new Map(cs.map((c) => [c.start, c]));
    for (const b of bars) {
      const c = byStart.get(b.start)!;
      expect(b.open).toBeCloseTo(c.open, 12);
      expect(b.close).toBeCloseTo(c.close, 12);
      expect(b.high).toBeGreaterThanOrEqual(c.high);
      expect(b.low).toBeLessThanOrEqual(c.low);
    }
    for (let i = 1; i < bars.length; i++) expect(bars[i].open).toBeCloseTo(bars[i - 1].close, 12);
    // The two prints are still there.
    expect(bars.filter((b) => b.volume > 0).map((b) => (b.start - T0) / M)).toEqual([5, 15]);
    app.disconnect();
  });
});

class QuietVest extends VestFeed {
  start(): void {}
  stop(): void {}
  live(): void {
    this.emitStatus('live');
  }
  push(t: Trade): void {
    this.emitTrade(t);
  }
}

describe('live: a quiet market re-reads the venue candles', () => {
  const setup = () => {
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline in tests')));
    const app = new OrderflowApp(cfg());
    app.derivedClient = undefined;
    app.tradeHistory.enabled = false;
    const feed = new QuietVest('NZD-USD-PERP');
    app.connect(feed, cfg());
    feed.live();
    return { app, feed };
  };

  it('flat bars after the last print take the candles; the next print extends the forming bar', async () => {
    const { app, feed } = setup();
    const base = Math.floor(Date.now() / M) * M;
    feed.push(tr(base + 1000, 0.555));
    app.tickBarClock(base + M + 100);
    app.tickBarClock(base + 2 * M + 100);
    expect(app.fp.bars.slice(1).every((b) => isEmptyBar(b) && b.high === b.low)).toBe(true);
    const cs = [
      { start: base, open: 0.555, high: 0.5553, low: 0.5549, close: 0.5552 },
      { start: base + M, open: 0.5552, high: 0.5558, low: 0.5551, close: 0.5557 },
      { start: base + 2 * M, open: 0.5557, high: 0.556, low: 0.5556, close: 0.5559 }, // forming
    ];
    const fetchBars = vi.fn(async () => cs.map((c) => candleToBar({ t: c.start, o: c.open, h: c.high, l: c.low, c: c.close, v: 0 }, app.grid)));
    expect(await app.syncQuietCandles(base + 2 * M + 5000, fetchBars as unknown as typeof fetchHistoryBars)).toBe(3);
    expect(app.fp.bars.map((b) => [b.open, b.close])).toEqual(cs.map((c) => [c.open, c.close]));
    // Throttled: no second fetch inside the sync window.
    expect(await app.syncQuietCandles(base + 2 * M + 6000, fetchBars as unknown as typeof fetchHistoryBars)).toBe(0);
    expect(fetchBars).toHaveBeenCalledTimes(1);
    // A print in the forming candle-filled bar: its open stays, the print extends it.
    feed.push(tr(base + 2 * M + 20_000, 0.5554));
    expect(app.fp.last).toMatchObject({ open: 0.5557, high: 0.556, low: 0.5554, close: 0.5554, volume: 1 });
    app.disconnect();
  });

  it('a liquid market (a print every bar, none print-less) never fetches', async () => {
    const { app, feed } = setup();
    const base = Math.floor(Date.now() / M) * M;
    feed.push(tr(base - M + 1000, 0.555));
    feed.push(tr(base + 1000, 0.5551));
    const fetchBars = vi.fn(async () => [] as FootprintBar[]);
    expect(await app.syncQuietCandles(base + 5000, fetchBars as unknown as typeof fetchHistoryBars)).toBe(0);
    expect(fetchBars).not.toHaveBeenCalled();
    app.disconnect();
  });
});
