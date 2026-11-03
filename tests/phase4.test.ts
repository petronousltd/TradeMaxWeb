import { describe, expect, it } from 'vitest';
import { IcebergDetector, PowerTradeDetector, StopRunDetector } from '../src/core/stopsIcebergs';
import { BookSnapshot, PriceGrid, Side, Trade } from '../src/core/types';
import { AggregateFeed, combineStatus, mergeBooks, VenueDeltaTracker, VenueTrade } from '../src/feeds/aggregate';
import { FeedBase, FeedStatus } from '../src/feeds/feed';
import { SpreadFeed } from '../src/feeds/spread';
import { fetchAggregateDerivatives, normaliseFunding } from '../src/positioning/aggregateStats';
import { liquidationPrice, LiqLevelModel, longShare } from '../src/positioning/liqLevels';
import binanceOi from './fixtures/phase4/binance_openInterest.json?raw';
import binancePrem from './fixtures/phase4/binance_premiumIndex.json?raw';
import binanceInfo from './fixtures/phase4/binance_fundingInfo.json?raw';
import bybitTk from './fixtures/phase4/bybit_tickers.json?raw';
import okxOi from './fixtures/phase4/okx_openInterest.json?raw';
import okxFr from './fixtures/phase4/okx_fundingRate.json?raw';
import bitgetTk from './fixtures/phase4/bitget_ticker.json?raw';
import bitgetFr from './fixtures/phase4/bitget_currentFundRate.json?raw';
import bitgetOi from './fixtures/phase4/bitget_openInterest.json?raw';
import deribitSum from './fixtures/phase4/deribit_bookSummary.json?raw';

const grid = new PriceGrid(1);
const t = (ts: number, price: number, size: number, side: Side): Trade => ({ ts, price, size, side });
const book = (ts: number, bids: Array<[number, number]>, asks: Array<[number, number]>): BookSnapshot => ({ ts, bids, asks });

class FakeFeed extends FeedBase {
  readonly hasDepth = true;
  readonly rowSizeHint = 1;
  constructor(
    readonly name: string,
    readonly symbol = 'BTC',
  ) {
    super();
  }
  start(): void {}
  stop(): void {}
  trade(x: Trade): void {
    this.emitTrade(x);
  }
  book(b: BookSnapshot): void {
    this.emitBook(b);
  }
  status(s: FeedStatus): void {
    this.emitStatus(s);
  }
}

describe('aggregate book merge', () => {
  const X = book(1000, [[100, 1], [99, 2]], [[101, 1]]);
  const Y = book(1000, [[100, 3], [98, 1]], [[101, 2], [102, 5]]);

  it('sums size per price and keeps per-venue contributions', () => {
    const m = mergeBooks([{ venue: 'X', book: X }, { venue: 'Y', book: Y }]);
    expect(m.bids.map((l) => [l.price, l.size])).toEqual([[100, 4], [99, 2], [98, 1]]);
    expect(m.asks.map((l) => [l.price, l.size])).toEqual([[101, 3], [102, 5]]);
    expect(m.bids[0].venues).toEqual({ X: 1, Y: 3 });
  });

  it('buckets to a tick: bids floor, asks ceil', () => {
    const m = mergeBooks([{ venue: 'X', book: book(0, [[100.3, 1], [100.7, 2]], [[101.2, 1], [101.9, 1]]) }], { tick: 1 });
    expect(m.bids).toEqual([{ price: 100, size: 3, venues: { X: 3 } }]);
    expect(m.asks).toEqual([{ price: 102, size: 2, venues: { X: 2 } }]);
  });

  it('alignBasis moves a perp trading $20 over spot onto the reference venue rows (books and prints)', () => {
    const spot = new FakeFeed('Spot');
    const perp = new FakeFeed('Perp');
    const agg = new AggregateFeed([spot, perp], { bookEveryMs: 0, alignBasis: true });
    const books: BookSnapshot[] = [];
    const trades: Trade[] = [];
    agg.onBook((b) => books.push(b));
    agg.onTrade((t) => trades.push(t));
    spot.book(book(1000, [[60000, 1]], [[60001, 1]]));
    perp.book(book(1001, [[60020, 2]], [[60021, 2]]));
    expect(agg.basis('Perp')).toBeCloseTo(-20);
    expect(agg.basis('Spot')).toBe(0);
    expect(books.at(-1)!.bids).toEqual([[60000, 3]]);
    perp.trade({ ts: 1002, price: 60021, size: 1, side: 'buy' });
    expect(trades.at(-1)!.price).toBeCloseTo(60001);
    // Off by default: prices pass through unchanged.
    const raw = new AggregateFeed([new FakeFeed('A'), new FakeFeed('B')]);
    expect(raw.basis('B')).toBe(0);
  });

  it('AggregateFeed throttles, drops stale venues, tags trades and combines status', () => {
    const x = new FakeFeed('X');
    const y = new FakeFeed('Y');
    let clock = 1000; // local receive clock (throttle / staleness); book ts stay exchange time
    const agg = new AggregateFeed([x, y], { bookEveryMs: 250, staleMs: 5000, now: () => clock });
    const books: BookSnapshot[] = [];
    const vts: VenueTrade[] = [];
    const statuses: Array<[FeedStatus, string | undefined]> = [];
    agg.onBook((b) => books.push(b));
    agg.onVenueTrade((v) => vts.push(v));
    agg.onStatus((s, d) => statuses.push([s, d]));

    x.book(X);
    clock = 1100;
    y.book({ ...Y, ts: 1100 }); // throttled
    expect(books).toHaveLength(1);
    clock = 1300;
    y.book({ ...Y, ts: 1300 });
    expect(books).toHaveLength(2);
    expect(books[1].bids[0]).toEqual([100, 4]);
    expect(agg.multibook()!.asks[1].venues).toEqual({ Y: 5 });

    clock = 7000;
    y.book({ ...Y, ts: 7000 }); // X (received at 1000) is now 6 s stale
    expect(books[2].bids[0]).toEqual([100, 3]);
    expect(agg.venueBooks().get('X')!.ts).toBe(1000);

    y.trade(t(7001, 100, 0.5, 'sell'));
    expect(vts[0]).toEqual({ ts: 7001, price: 100, size: 0.5, side: 'sell', venue: 'Y' });

    x.status('live');
    y.status('connecting');
    expect(statuses.at(-1)).toEqual(['live', '1/2 live · Y connecting']);
  });

  it('combineStatus prefers the most alive state', () => {
    expect(combineStatus([{ venue: 'A', status: 'error' }, { venue: 'B', status: 'reconnecting' }]).status).toBe('reconnecting');
    expect(combineStatus([{ venue: 'A', status: 'done' }, { venue: 'B', status: 'done' }]).status).toBe('done');
    expect(combineStatus([{ venue: 'A', status: 'error' }, { venue: 'B', status: 'stopped' }]).status).toBe('error');
  });
});

describe('VenueDeltaTracker', () => {
  it('splits cumulative and rolling delta by venue', () => {
    const d = new VenueDeltaTracker([60_000]);
    d.add({ ...t(0, 100, 2, 'buy'), venue: 'X' });
    d.add({ ...t(500, 100, 1, 'sell'), venue: 'Y' });
    d.add({ ...t(61_000, 100, 1, 'sell'), venue: 'X' });
    d.add({ ...t(61_500, 100, 3, 'buy'), venue: 'Y' });

    const cum = Object.fromEntries(d.cumulative().map((r) => [r.venue, r]));
    expect(cum.X).toMatchObject({ buy: 2, sell: 1, delta: 1, volume: 3 });
    expect(cum.Y).toMatchObject({ buy: 3, sell: 1, delta: 2, volume: 4 });
    expect(cum.X.share).toBeCloseTo(3 / 7);
    expect(d.totalDelta()).toBe(3);

    const w = Object.fromEntries(d.window(60_000).map((r) => [r.venue, r]));
    expect(w.X).toMatchObject({ buy: 0, sell: 1, delta: -1 });
    expect(w.Y).toMatchObject({ buy: 3, sell: 0, delta: 3 });
    expect(w.X.share).toBeCloseTo(0.25);
  });
});

describe('aggregate derivatives (recorded fixtures, mocked fetch)', () => {
  const routes: Array<[string, string]> = [
    ['fapi/v1/openInterest', binanceOi],
    ['fapi/v1/premiumIndex', binancePrem],
    ['fapi/v1/fundingInfo', binanceInfo],
    ['api.bybit.com/v5/market/tickers', bybitTk],
    ['okx.com/api/v5/public/open-interest', okxOi],
    ['okx.com/api/v5/public/funding-rate', okxFr],
    ['mix/market/ticker', bitgetTk],
    ['mix/market/current-fund-rate', bitgetFr],
    ['mix/market/open-interest', bitgetOi],
    ['get_book_summary_by_currency', deribitSum],
  ];
  const mockFetch = (fail?: string) =>
    (async (url: string) => {
      const hit = routes.find(([k]) => String(url).includes(k));
      if (!hit || (fail && String(url).includes(fail))) return new Response('err', { status: 500 });
      return new Response(hit[1], { status: 200 });
    }) as unknown as typeof fetch;

  it('normalises funding by interval', () => {
    expect(normaliseFunding(0.0001, 8)).toEqual({ funding8h: 0.0001, fundingAnnualPct: expect.closeTo(10.95, 10) });
    const h4 = normaliseFunding(0.0001, 4);
    expect(h4.funding8h).toBeCloseTo(0.0002, 12);
    expect(h4.fundingAnnualPct).toBeCloseTo(21.9, 10);
  });

  it('normalises OI to coins and USD per venue and weights funding by OI', async () => {
    const r = await fetchAggregateDerivatives('BTC', { fetchFn: mockFetch() });
    expect(r.errors).toEqual([]);
    const v = Object.fromEntries(r.rows.map((x) => [x.venue, x]));

    expect(v.Binance).toMatchObject({ symbol: 'BTCUSDT', oiCoins: 94218.804, fundingIntervalHours: 8, fundingRate: 0.0001 });
    expect(v.Binance.oiUsd).toBeCloseTo(94218.804 * 80879.7159058, 2);
    expect(v.Bybit).toMatchObject({ oiCoins: 62791.663, oiUsd: 5079001616.75, fundingIntervalHours: 8 });
    expect(v.OKX.oiCoins).toBeCloseTo(31020.5016, 4);
    expect(v.OKX.oiUsd).toBeCloseTo(2509474824.0857, 3);
    expect(v.OKX.fundingIntervalHours).toBe(8); // (nextFundingTime − fundingTime) / 1h
    expect(v.Bitget).toMatchObject({ markPrice: 80885.1, fundingRate: 0.000033 });
    expect(v.Bitget.oiCoins).toBeCloseTo(36328.1168, 6);
    // Bitget's dedicated /open-interest endpoint reports the same number as ticker.holdingAmount.
    expect(Number(JSON.parse(bitgetOi).data.openInterestList[0].size)).toBe(v.Bitget.oiCoins);
    expect(v.Bitget.fundingAnnualPct).toBeCloseTo(0.000033 * 3 * 365 * 100, 10);
    // Deribit inverse perp: USD OI → coins at mark.
    expect(v.Deribit.oiUsd).toBe(723840340);
    expect(v.Deribit.oiCoins).toBeCloseTo(723840340 / 80859.4, 6);
    expect(v.Deribit.funding8h).toBe(0.00005373);
    expect(r.deribitDatedOiUsd).toBe(39826790 + 278860350);

    const tot = r.rows.reduce((s, x) => s + x.oiUsd, 0);
    expect(r.totalOiUsd).toBeCloseTo(tot, 2);
    expect(r.oiWeightedFunding8h).toBeCloseTo(r.rows.reduce((s, x) => s + x.funding8h * x.oiUsd, 0) / tot, 15);
    expect(r.oiWeightedFundingAnnualPct).toBeCloseTo(r.oiWeightedFunding8h * 1095 * 100, 10);
  });

  it('reports a failing venue without failing the rest', async () => {
    const r = await fetchAggregateDerivatives('BTC', { fetchFn: mockFetch('okx.com') });
    expect(r.rows.map((x) => x.venue)).not.toContain('OKX');
    expect(r.rows).toHaveLength(4);
    expect(r.errors[0]).toMatch(/^OKX: 500/);
  });
});

describe('estimated liquidation levels', () => {
  it('matches the hand-computed formula', () => {
    expect(liquidationPrice(100, 10, 'long', 0.005)).toBeCloseTo(90.5, 10);
    expect(liquidationPrice(100, 10, 'short', 0.005)).toBeCloseTo(109.5, 10);
    expect(liquidationPrice(100, 100, 'long', 0.005)).toBeCloseTo(99.5, 10);
    expect(liquidationPrice(100, 100, 'short', 0.005)).toBeCloseTo(100.5, 10);
  });

  it('splits new OI by taker ratio, sweeps traded-through levels and closes pro rata on OI drops', () => {
    const m = new LiqLevelModel({ rowSize: 0.5, tiers: [{ leverage: 10, weight: 1 }], mmr: 0.005 });
    m.addBar({ ts: 0, price: 100, oiChange: 10, takerBuy: 3, takerSell: 1 }); // $1000: 75% long, 25% short
    expect(m.rows()).toEqual([
      { price: 90.5, longUsd: 750, shortUsd: 0, total: 750, estimate: true },
      { price: 109.5, longUsd: 0, shortUsd: 250, total: 250, estimate: true },
    ]);
    const swept = m.addBar({ ts: 60_000, price: 95, low: 90, high: 96, oiChange: 0 });
    expect(swept).toEqual([{ ts: 60_000, price: 90.5, side: 'long', usd: 750 }]);
    expect(m.rows()).toHaveLength(1);
    m.addBar({ ts: 120_000, price: 100, low: 95, high: 100, oiChange: -1.25 }); // closes $125 of $250
    expect(m.rows()[0]).toMatchObject({ price: 109.5, shortUsd: 125 });
  });

  it('falls back to price direction without taker data', () => {
    expect(longShare({ ts: 0, price: 100, open: 99, oiChange: 1 }, undefined, 0.6)).toBe(0.6);
    expect(longShare({ ts: 0, price: 98, oiChange: 1 }, 99, 0.6)).toBeCloseTo(0.4);
    expect(longShare({ ts: 0, price: 99, oiChange: 1 }, 99)).toBe(0.5);
  });
});

describe('icebergs', () => {
  it('flags a level that keeps reloading while trading more than it shows', () => {
    const d = new IcebergDetector(grid, { minRefills: 3, executedRatio: 2 });
    d.onBook(book(0, [[100, 5]], [[101, 5]]));
    const sigs = [];
    for (let i = 1; i <= 3; i++) {
      sigs.push(d.onTrade(t(i * 100, 100, 5, 'sell')));
      sigs.push(d.onBook(book(i * 100 + 50, [[100, 5]], [[101, 5]])));
    }
    const s = sigs.filter(Boolean);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ side: 'bid', price: 100, executed: 15, maxDisplayed: 5, refills: 3, hiddenEstimate: 10, avgRefill: 5 });
  });

  it('ignores a level that is simply consumed', () => {
    const d = new IcebergDetector(grid, { minRefills: 1, executedRatio: 1 });
    d.onBook(book(0, [[100, 5], [99, 5]], [[101, 5]]));
    expect(d.onTrade(t(10, 100, 3, 'sell'))).toBeUndefined();
    expect(d.onBook(book(20, [[100, 2], [99, 5]], [[101, 5]]))).toBeUndefined(); // 5 − 3 = 2: no refill
  });
});

describe('stop runs', () => {
  const ramp = [100, 105, 101, 104, 102, 103, 101, 104, 100, 103, 102];
  const warm = (d: StopRunDetector) => ramp.forEach((p, i) => expect(d.onTrade(t(i * 1000, p, 1, i % 2 ? 'buy' : 'sell'))).toBeUndefined());

  it('detects a multi-level buy sweep right after the swing high breaks', () => {
    const d = new StopRunDetector(grid, { lookbackMs: 60_000, minAgeMs: 5000, burstMs: 1000, minLevels: 3 });
    warm(d);
    expect(d.onTrade(t(20_000, 106, 2, 'buy'))).toBeUndefined();
    expect(d.onTrade(t(20_100, 107, 2, 'buy'))).toBeUndefined();
    expect(d.onTrade(t(20_200, 108, 3, 'buy'))).toEqual({
      ts: 20_200,
      direction: 'up',
      side: 'buy',
      swingPrice: 105,
      levels: 3,
      volume: 7,
      extreme: 108,
    });
  });

  it('detects a sell sweep below the swing low; ignores a one-level poke', () => {
    const d = new StopRunDetector(grid, { lookbackMs: 60_000, minAgeMs: 5000, burstMs: 1000, minLevels: 3 });
    warm(d);
    d.onTrade(t(20_000, 106, 1, 'buy')); // pokes above 105 but no follow-through
    expect(d.onTrade(t(21_500, 106, 1, 'buy'))).toBeUndefined();
    d.onTrade(t(30_000, 99, 1, 'sell'));
    d.onTrade(t(30_200, 98, 1, 'sell'));
    expect(d.onTrade(t(30_400, 97, 1, 'sell'))).toMatchObject({ direction: 'down', swingPrice: 100, levels: 3, extreme: 97 });
  });
});

describe('power trades', () => {
  const baseline = (d: PowerTradeDetector) => {
    for (let k = 0; k < 20; k++) expect(d.onTrade(t(k * 1000 + 500, 100, 1, k % 2 ? 'sell' : 'buy'))).toBeUndefined();
  };

  it('fires on a one-sided burst ≥ multiple × baseline with the cluster price range', () => {
    const d = new PowerTradeDetector({ windowMs: 1000, multiple: 5, minDeltaShare: 0.6, warmupBuckets: 10 });
    baseline(d);
    expect(d.baseline()).toBe(1);
    expect(d.onTrade(t(20_000, 100, 2, 'buy'))).toBeUndefined();
    expect(d.onTrade(t(20_100, 101, 2, 'buy'))).toBeUndefined();
    const p = d.onTrade(t(20_300, 102, 2, 'buy'))!;
    expect(p).toMatchObject({ side: 'buy', buy: 6, sell: 1, volume: 6, priceLow: 100, priceHigh: 102, trades: 4, start: 19_500, end: 20_300 });
    expect(p.deltaShare).toBeCloseTo(5 / 7);
    expect(p.vwap).toBeCloseTo((100 + 200 + 202 + 204) / 7);
    expect(p.multiple).toBeCloseTo(6);
    expect(d.onTrade(t(20_400, 102, 0.1, 'buy'))).toBeUndefined(); // same cluster never fires twice
  });

  it('does not fire on a balanced two-sided burst', () => {
    const d = new PowerTradeDetector({ windowMs: 1000, multiple: 5, minDeltaShare: 0.6, warmupBuckets: 10 });
    baseline(d);
    const out = [3, 3, 3, 3].map((s, i) => d.onTrade(t(20_000 + i * 50, 100, s, i % 2 ? 'sell' : 'buy')));
    expect(out.every((x) => x === undefined)).toBe(true);
  });
});

describe('spread feed', () => {
  it('builds A − k·B with min-leg volume and inverted B side', () => {
    const a = new FakeFeed('A', 'BTCUSDT');
    const b = new FakeFeed('B', 'ETHUSDT');
    const s = new SpreadFeed(a, b, { k: 1.5 });
    const out: Trade[] = [];
    s.onTrade((x) => out.push(x));
    a.trade(t(1, 100, 2, 'buy')); // no B yet
    expect(out).toHaveLength(0);
    b.trade(t(2, 50, 3, 'buy'));
    expect(out[0]).toEqual({ ts: 2, price: 25, size: 2, side: 'sell' });
    a.trade(t(3, 101, 1, 'sell'));
    expect(out[1]).toEqual({ ts: 3, price: 26, size: 1, side: 'sell' });
    expect(s.hasDepth).toBe(false);
  });

  it('builds A / B in ratio mode and is live only when both legs are', () => {
    const a = new FakeFeed('A');
    const b = new FakeFeed('B');
    const s = new SpreadFeed(a, b, { mode: 'ratio' });
    const out: Trade[] = [];
    const st: FeedStatus[] = [];
    s.onTrade((x) => out.push(x));
    s.onStatus((x) => st.push(x));
    b.trade(t(1, 50, 4, 'sell'));
    a.trade(t(2, 100, 1, 'buy'));
    expect(out[0]).toEqual({ ts: 2, price: 2, size: 1, side: 'buy' });
    a.status('live');
    expect(st.at(-1)).toBe('connecting');
    b.status('live');
    expect(st.at(-1)).toBe('live');
  });
});
