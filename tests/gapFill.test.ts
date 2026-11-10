import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppConfig, OrderflowApp } from '../src/app';
import { fillBarGaps, FootprintAggregator, isEmptyBar } from '../src/core/footprint';
import { PriceGrid, Trade } from '../src/core/types';
import { OkxFeed } from '../src/feeds/exchanges';
import { FeedBase } from '../src/feeds/feed';
import { GAP_FILL_24_7_MS, GAP_FILL_SESSION_MS, gapFillMs, isDerivAlwaysOpen } from '../src/feeds/gapPolicy';
import { fetchHistoryBars } from '../src/feeds/history';
import { SyntheticFeed } from '../src/feeds/synthetic';
import { DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK } from '../src/strategy/risk';

const M = 60_000;
const grid = new PriceGrid(0.01);
const tr = (min: number, price: number, sec = 5, size = 1): Trade => ({ ts: min * M + sec * 1000, price, size, side: 'buy' });

describe('quiet minutes become flat candles (no skipped bars)', () => {
  it('fills the empty minutes between two prints with flat bars at the previous close', () => {
    const fp = new FootprintAggregator(grid, M, 3000);
    fp.fillGapMs = GAP_FILL_24_7_MS;
    fp.add(tr(10, 100));
    const u = fp.add(tr(14, 101));
    expect(fp.bars.map((b) => b.start / M)).toEqual([10, 11, 12, 13, 14]);
    expect(fp.bars.slice(1, 4).every((b) => isEmptyBar(b) && b.open === 100 && b.high === 100 && b.close === 100)).toBe(true);
    // The real bar closes, not a placeholder.
    expect(u.closed?.start).toBe(10 * M);
    expect(fp.last).toMatchObject({ open: 101, close: 101, volume: 1 });
  });

  it('keeps long gaps (closed session) and leaves gaps alone when filling is off', () => {
    const fp = new FootprintAggregator(grid, M, 3000);
    fp.fillGapMs = GAP_FILL_SESSION_MS;
    fp.add(tr(0, 100));
    fp.add(tr(61, 100)); // the CME daily break: 60 empty minutes stay a gap
    expect(fp.bars).toHaveLength(2);
    const off = new FootprintAggregator(grid, M, 3000);
    off.add(tr(0, 100));
    off.add(tr(5, 100));
    expect(off.bars).toHaveLength(2);
  });

  it('the bar clock opens the next candle on time and closes the finished bar once', () => {
    const fp = new FootprintAggregator(grid, M, 3000);
    fp.fillGapMs = GAP_FILL_24_7_MS;
    fp.add(tr(20, 100, 10));
    fp.add(tr(20, 102, 40));
    expect(fp.rollTo(20 * M + 59_000).rolled).toBe(false); // same minute
    const r = fp.rollTo(21 * M + 200);
    expect(r.rolled).toBe(true);
    expect(r.closed?.start).toBe(20 * M);
    expect(fp.last).toMatchObject({ start: 21 * M, open: 102, close: 102, volume: 0 });
    // Quiet minute 21 → the next roll reports no close (a flat bar never "closes").
    expect(fp.rollTo(22 * M + 100)).toEqual({ rolled: true, closed: undefined });
    // The first print in the rolled bar opens it at the print, like any new bar.
    const u = fp.add(tr(22, 99, 30));
    expect(u.isNewBar).toBe(false);
    expect(u.closed).toBeUndefined();
    expect(fp.last).toMatchObject({ start: 22 * M, open: 99, high: 99, low: 99, close: 99, volume: 1 });
    expect(fp.bars.map((b) => b.start / M)).toEqual([20, 21, 22]);
  });

  it('history gaps are filled; non-time bars are never padded', () => {
    const fp = new FootprintAggregator(grid, M, 3000);
    fp.add(tr(0, 100));
    fp.add(tr(3, 100));
    expect(fillBarGaps(fp.bars, M, GAP_FILL_SESSION_MS).map((b) => b.start / M)).toEqual([0, 1, 2, 3]);
    fp.fillGapMs = GAP_FILL_SESSION_MS;
    fp.fillGaps();
    expect(fp.bars).toHaveLength(4);
    const tick = new FootprintAggregator(grid, M, 3000, { kind: 'tick', size: 2, minutes: 1 });
    tick.fillGapMs = GAP_FILL_24_7_MS;
    tick.add(tr(0, 100));
    tick.add(tr(0, 100, 6));
    tick.add(tr(9, 100));
    expect(tick.rollTo(20 * M).rolled).toBe(false);
    expect(tick.bars).toHaveLength(2);
  });
});

describe('gap policy', () => {
  it('crypto venues and Deriv synthetics fill a day; other markets stay under an hour', () => {
    expect(gapFillMs(new OkxFeed())).toBe(GAP_FILL_24_7_MS);
    expect(gapFillMs(new SyntheticFeed({ seed: 1 }))).toBe(GAP_FILL_SESSION_MS);
    expect(gapFillMs(undefined)).toBe(0);
    expect(['R_100', '1HZ100V', 'BOOM1000', 'CRASH500', 'JD10', 'stpRNG', 'cryBTCUSD'].every(isDerivAlwaysOpen)).toBe(true);
    expect(['frxEURUSD', 'OTC_NDX'].some(isDerivAlwaysOpen)).toBe(false);
  });
});

describe('history paging (venues capping one request below 1000 bars)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('OKX: pages back with `after` until the bars wanted are in', async () => {
    const now = 1_800_000_000_000 - (1_800_000_000_000 % M);
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      const after = /after=(\d+)/.exec(url);
      const limit = Number(/limit=(\d+)/.exec(url)![1]);
      const top = after ? Number(after[1]) - M : now;
      const data = Array.from({ length: limit }, (_, k) => [String(top - k * M), '1', '2', '0.5', '1.5', '10', '10']);
      return new Response(JSON.stringify({ data }), { status: 200 });
    });
    const bars = await fetchHistoryBars(new OkxFeed(), M, grid, 1200);
    expect(bars).toHaveLength(1200);
    expect(urls).toHaveLength(10); // 300 recent + 9 older pages of 100
    expect(bars[bars.length - 1].start).toBe(now);
    for (let i = 1; i < bars.length; i++) expect(bars[i].start - bars[i - 1].start).toBe(M);
  });

  it('short pages (fewer candles than asked) never leave holes: later parallel pages are dropped and refetched', async () => {
    const now = 1_800_000_000_000 - (1_800_000_000_000 % M);
    vi.stubGlobal('fetch', async (url: string) => {
      const after = /after=(\d+)/.exec(url);
      const limit = Number(/limit=(\d+)/.exec(url)![1]);
      const top = after ? Number(after[1]) - M : now;
      const rows = after ? Math.min(limit, 37) : limit; // the venue returns 37 rows per older page
      const data = Array.from({ length: rows }, (_, k) => [String(top - k * M), '1', '2', '0.5', '1.5', '10', '10']);
      return new Response(JSON.stringify({ data }), { status: 200 });
    });
    const bars = await fetchHistoryBars(new OkxFeed(), M, grid, 1200);
    expect(bars.length).toBeGreaterThan(300);
    for (let i = 1; i < bars.length; i++) expect(bars[i].start - bars[i - 1].start).toBe(M);
  });
});

describe('app bar clock', () => {
  class LiveFeed extends FeedBase {
    readonly name = 'Live';
    readonly symbol = 'LIVE';
    readonly rowSizeHint = 0.5;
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

  it('opens the next candle at the boundary and closes the finished bar on time (strategy sees it)', () => {
    const cfg: AppConfig = { timeframeMs: M, rowSize: 0.5, strategy: { ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' }, risk: DEFAULT_RISK, bookAbsorption: {} as AppConfig['bookAbsorption'] };
    const app = new OrderflowApp(cfg);
    app.derivedClient = undefined;
    app.tradeHistory.enabled = false;
    const feed = new LiveFeed();
    app.connect(feed, cfg);
    feed.live();
    const now = Math.floor(Date.now() / M) * M;
    feed.push({ ts: Date.now(), price: 100, size: 1, side: 'buy' });
    const closes: number[] = [];
    const orig = app.strategy.onBarClose.bind(app.strategy);
    app.strategy.onBarClose = (b) => {
      closes.push(b.start);
      orig(b);
    };
    expect(app.tickBarClock(now + 30_000)).toBe(false);
    expect(app.tickBarClock(now + M + 100)).toBe(true);
    expect(app.fp.last).toMatchObject({ start: now + M, close: 100, volume: 0 });
    expect(closes).toEqual([now]);
    // A quiet minute rolls again without a second close.
    expect(app.tickBarClock(now + 2 * M + 100)).toBe(true);
    expect(closes).toEqual([now]);
    expect(app.fp.bars.map((b) => b.start - now)).toEqual([0, M, 2 * M]);
    app.disconnect();
  });
});
