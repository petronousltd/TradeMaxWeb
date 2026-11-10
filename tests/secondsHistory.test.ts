import { describe, expect, it, vi } from 'vitest';
import type { Trade } from '../src/core/types';

// Seconds charts: older trades are paged in the background. The venue here holds 2 trades per second for the
// last 3 hours and, like Binance / Coinbase, pages back from its NEWEST print whatever end time is asked.
const NOW = 1_800_000_000_000;
const calls: Array<[number, number]> = [];
vi.mock('../src/feeds/tradeHistory', async (orig) => {
  const real = await orig<typeof import('../src/feeds/tradeHistory')>();
  return {
    ...real,
    fetchTradeHistory: async (_feed: unknown, since: number, until: number, opts: { maxTrades?: number } = {}): Promise<Trade[]> => {
      calls.push([since, until]);
      const out: Trade[] = [];
      for (let ts = NOW - 500; ts >= Math.max(since, NOW - 3 * 3_600_000) && out.length < (opts.maxTrades ?? 150_000); ts -= 500)
        out.push({ ts, price: 100 + ((ts / 500) % 7), size: 1, side: ts % 1000 ? 'buy' : 'sell' });
      return out.reverse();
    },
  };
});

const { OrderflowApp } = await import('../src/app');
const { FeedBase } = await import('../src/feeds/feed');
const { DEFAULT_CREAMER } = await import('../src/strategy/creamer');
const { DEFAULT_RISK } = await import('../src/strategy/risk');

class Feed extends FeedBase {
  readonly name = 'Secs';
  readonly symbol = 'SECS';
  readonly rowSizeHint = 0.5;
  readonly hasDepth = false;
  push(t: Trade): void {
    this.emitTrade(t);
  }
  start(): void {}
  stop(): void {}
}

const makeApp = (tf: number) => {
  const cfg = { timeframeMs: tf, rowSize: 0.5, strategy: { ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' }, risk: DEFAULT_RISK, bookAbsorption: {} } as ConstructorParameters<typeof OrderflowApp>[0];
  const app = new OrderflowApp(cfg);
  app.derivedClient = undefined;
  app.tradeHistory.enabled = false;
  const feed = new Feed();
  app.connect(feed, cfg);
  return { app, feed };
};

describe('seconds charts: history from older trade pages', () => {
  it('pages back until the chart holds 1200 bars, exact and gap-free', async () => {
    const tf = 5000;
    const { app, feed } = makeApp(tf);
    // The live chart starts with a few bars.
    for (let ts = NOW - 20_000; ts < NOW; ts += 500) feed.push({ ts, price: 100, size: 1, side: 'buy' });
    // (the live prints repeat the venue's newest trades: only what is older than the chart is added)
    const before = app.fp.bars.length;
    const added = await app.deepenSecondsHistory(feed, new AbortController().signal);
    const b = app.fp.bars;
    expect(before).toBe(4);
    expect(b.length).toBeGreaterThanOrEqual(1200);
    expect(added).toBe(b.length - before);
    expect(calls).toHaveLength(1); // one long pass back from the newest print
    for (let i = 1; i < b.length; i++) expect(b[i].start - b[i - 1].start).toBe(tf);
    expect(b.slice(1, -before).every((x) => x.trades === 10 && !x.approx)).toBe(true);
    app.disconnect();
  });

  it('stops when the venue has nothing older (latest-prints-only venues)', async () => {
    calls.length = 0;
    const { app, feed } = makeApp(1000);
    feed.push({ ts: NOW - 5 * 3_600_000, price: 100, size: 1, side: 'buy' }); // older than anything the venue holds
    expect(await app.deepenSecondsHistory(feed, new AbortController().signal)).toBe(0);
    expect(calls).toHaveLength(1);
    app.disconnect();
  });
});
