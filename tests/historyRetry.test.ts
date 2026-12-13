import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppConfig, OrderflowApp } from '../src/app';
import { candleToBar } from '../src/feeds/history';
import { FeedBase } from '../src/feeds/feed';
import { PriceGrid } from '../src/core/types';
import { DEFAULT_CREAMER } from '../src/strategy/creamer';
import { DEFAULT_RISK } from '../src/strategy/risk';

// The chart's candle history: a busy venue (Deriv refusing a socket while scanners hold many) failed once and the chart
// was left with only the live bar. The history now retries with backoff.
const fetchMock = vi.fn();
const beforeMock = vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []);
vi.mock('../src/feeds/history', async (orig) => ({
  ...(await orig<typeof import('../src/feeds/history')>()),
  hasHistory: () => true,
  fetchHistoryBars: (...a: unknown[]) => fetchMock(...a),
  // The 6-month background paging finds nothing older here, so only the retries call fetchHistoryBars.
  hasOlderPages: () => true,
  fetchHistoryBarsBefore: (...a: unknown[]) => beforeMock(...a),
}));
vi.mock('../src/feeds/tradeHistory', async (orig) => ({ ...(await orig<typeof import('../src/feeds/tradeHistory')>()), hasTradeHistory: () => false }));

const TF = 3_600_000;
class QuietFeed extends FeedBase {
  readonly name = 'Test venue';
  readonly symbol = 'JD10';
  readonly rowSizeHint = 0.01;
  readonly hasDepth = false;
  start(): void {
    this.emitStatus('live');
  }
  stop(): void {}
}

function makeApp(): OrderflowApp {
  const cfg: AppConfig = { timeframeMs: TF, rowSize: 0.01, strategy: { ...DEFAULT_CREAMER, tz: 'UTC', sessionStart: '00:00' }, risk: { ...DEFAULT_RISK }, bookAbsorption: {} as AppConfig['bookAbsorption'] };
  const app = new OrderflowApp(cfg);
  app.derivedClient = undefined;
  app.connect(new QuietFeed(), cfg);
  return app;
}

const hist = (n: number) => {
  const grid = new PriceGrid(0.01);
  const t0 = Math.floor(Date.now() / TF) * TF - n * TF;
  return Array.from({ length: n }, (_, k) => candleToBar({ t: t0 + k * TF, o: 100 + k, h: 101 + k, l: 99 + k, c: 100.5 + k, v: 10 }, grid));
};
const flush = async () => {
  for (let k = 0; k < 5; k++) await Promise.resolve();
};

afterEach(() => {
  vi.useRealTimers();
  fetchMock.mockReset();
});

describe('chart candle history retries', () => {
  it('retries after a failure and fills the chart', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValueOnce(new Error('socket error')).mockResolvedValueOnce(hist(50));
    const app = makeApp();
    await flush();
    expect(app.events.some((e) => /not loaded \(socket error\) — retrying in 5 s/.test(e.text))).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(app.fp.bars.length).toBeGreaterThanOrEqual(50);
    expect(app.events.some((e) => /^History: 50 bars/.test(e.text))).toBe(true);
  });

  it('gives up with a warning after the last retry', async () => {
    vi.useFakeTimers();
    fetchMock.mockRejectedValue(new Error('timeout'));
    const app = makeApp();
    await flush();
    for (const s of [5, 15, 45, 120]) {
      await vi.advanceTimersByTimeAsync(s * 1000);
      await flush();
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(app.events.some((e) => /History backfill failed for Test venue: timeout/.test(e.text))).toBe(true);
  });

  it('an empty reply (no candles for this timeframe) is not retried', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue([]);
    makeApp();
    await flush();
    await vi.advanceTimersByTimeAsync(200_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('6-month background candle history', () => {
  it('pages older candles in front of the chart until the venue has nothing older', async () => {
    fetchMock.mockResolvedValue(hist(50));
    const app = makeApp();
    await flush();
    await new Promise((r) => setTimeout(r, 0));
    const first = app.fp.bars[0].start;
    const grid = new PriceGrid(0.01);
    const older = Array.from({ length: 30 }, (_, k) => candleToBar({ t: first - (30 - k) * TF, o: 90, h: 91, l: 89, c: 90.5, v: 5 }, grid, 16));
    beforeMock.mockResolvedValueOnce(older).mockResolvedValue([]);
    const n0 = app.fp.bars.length;
    const added = await app.deepenCandleHistory(app.feed!, new AbortController().signal);
    expect(added).toBe(30);
    expect(app.fp.bars.length).toBe(n0 + 30);
    expect(app.fp.bars[0].start).toBe(first - 30 * TF);
    expect(app.events.some((e) => /chart now reaches back/.test(e.text))).toBe(true);
  });
});
